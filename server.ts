/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import path from 'path';
import fs from 'fs';
import os from 'os';
import v8 from 'v8';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import dotenv from 'dotenv';
import axios from 'axios';
import cron from 'node-cron';
import { CallRecord, LogEntry, SystemConfig, ModelType, DashboardStats, KeyFacts, VkConfig, YclientsConfig, GigaChatModel, SttProvider, SystemNotification, NotificationType, UserRole, ContextClarification, AudioSourceType, HallAudioSource, HallAudioCoverageReport } from './src/types.js';
import { transcribeWithRetry, fixDuplicatedTranscript, refineTranscriptRoles } from './src/services/speechkit.js';
import { computeHallAudioCoverage } from './src/services/transcriptUtils.js';
import { transcribeAudio, resolveActiveSttProvider, getSttProviderLabel, normalizeSttProvider } from './src/services/transcriptionService.js';
import { isTbankVoiceKitConfigured } from './src/services/tbank-voicekit.js';
import { transcribeHallAudioWithPipeline, transcribeHallPcPairWithPipeline } from './src/services/hallAudioPipeline.js';
import {
  getGigaAmConfig,
  isGigaAmConfigured,
  formatGigaAsrIncidentSummary,
  getAsrQueueStatus,
  classifyAsrFailReason,
  formatAsrModelNotFoundVkAlert,
  formatAsr404ConsecutiveVkAlert,
  formatAsrServiceUnavailableVkAlert,
  shouldAutoRetryPendingAsrCall,
  computeAsr404RetryDelayMs,
  runAsrHealthCheckProbe,
  ASR_404_ALERT_CONSECUTIVE_THRESHOLD,
  ASR_404_POST_RECOVERY_RESET_MINUTES,
  ASR_SERVICE_UNAVAILABLE_STATUS_LABEL,
  ASR_CLIENT_FRIENDLY_WAITING_TEXT,
  getAsrSilenceProbeIntervalMs,
} from './src/services/gigaam-asr.js';
import {
  savePendingTranscriptionAudio,
  loadPendingTranscriptionAudio,
  deletePendingTranscriptionAudio,
  uploadEncryptedAudioOriginalToS3,
  downloadEncryptedAudioOriginalFromS3,
  buildPhoneArchiveS3Key,
  getArchiveS3Client,
  probeAndConfigureHallBucketProtection,
} from './src/services/s3-archive.js';
import {
  getHallS3VersionCleanupSettings,
  initS3VersionCleanupScheduler,
} from './src/services/s3VersionCleanup.js';
import { analyzeWithRetry, getGigaChatQueueStatus, extractEssenceDetails, formatSummaryWithEssence, generateNextStepsWithAI, isMasterNameValid, clarifyCallContextWithGigaChat, extractStructuredCallSummary, extractCallEvaluation, harmonizeMistakesAndEvaluation, filterOutdatedReminderMistakes, reconcileMistakesWithCriteria, generateLocalFallbackAnalysis, generateLocalHallFallbackAnalysis, clearCrmMastersCache } from './src/services/gigachat.js';
import { clearYclientsCache, fetchYclientsMasters, isYclientsDailySyncDue, normalizeYclientsSyncTime, getYclientsMastersSyncStatus, getEffectiveYclientsConfig, getPersistedYclientsMasterNames } from './src/services/yclients.js';
import { matchMasterToYclientsList } from './src/services/masterMatcher.js';
import { detectSalonTheme, resolveSalonName, LOGIN_FORM_TITLE } from './src/services/salonBranding.js';
import {
  validateWcgpWebhookOrigin,
  validateCallBelongsToSalon,
  validateS3SnapshotForSalon,
  normalizeSalonScope,
  normalizeSalonId,
  resolveEffectiveSalonId,
  resolveAuthorizedSalonId,
  extractVatsHostFromUrl,
  extractVatsNumericId,
  isSafeWcgpHost,
  SalonIsolationContext,
} from './src/services/salonIsolation.js';
import { parseCallDateRange, filterCallsByDateRange } from './src/services/callDateRange.js';
import { resolveCallAdministratorName, extractAdministratorIntroNameFromTranscript } from './src/services/administratorIdentity.js';
import { classifyCallContext } from './src/services/summaryUtils.js';
import { anonymizeTranscript, maskPhone } from './src/services/anonymize.js';
import { readStoreSync, writeStore, writeStoreSyncAtomic, flushStoreWrite, getDefaultConfig } from './src/store/store.js';
import { loadServerEnvironment, persistServerEnvVars, hydrateStoreFromServerEnv, getEnvValue } from './src/services/serverEnv.js';
import {
  DEFAULT_MEGAFON_API_URL,
  DEFAULT_MEGAFON_REPORT_ID,
  MEGAFON_MGF_CALLS_FIELDS,
  MegafonApiError,
  isForbiddenLegacyMegafonUrl,
  normalizeMegafonApiUrl,
  parseMegafonReportId,
  resolveMegafonReportId,
  sanitizeMegafonLogText,
  validateMegafonCallsRequestParams,
  classifyMegafonJsonRpcError,
  computeMaxCommunicationId,
} from './src/services/megafonJsonRpc.js';
import { readConsentStoreSync, writeConsentStore } from './src/store/consent-store.js';
import { ensureAutoConsent, getConsentForPhone, registerConsent, syncConsentsFromCalls } from './src/store/consents.js';
import { initCleanupScheduler, runCleanupNow } from './src/store/cleanup.js';
import { consentsRouter } from './src/routes/consents.js';
import { settingsRouter } from './src/routes/settings.js';
import { authRouter, adminUsersRouter, getCurrentUserRole, getCurrentUser, logAccess, requireRole } from './src/routes/auth.js';
import { adminRouter } from './src/routes/admin.js';
import { registerAdminHallPollTrigger } from './src/routes/adminHall.js';
import {
  createHallRouter,
  buildAndStoreHallCallRecord,
  ingestHallFileWithPairing,
  setHallTrackArchiveKey,
  releaseExpiredWaitingHallPairs,
} from './src/routes/hall.js';
import { runHallInboxPollCycle, getHallInboxPollerState } from './src/services/hallInboxPoller.js';
import { getHallDialogueWindowSettings } from './src/services/hallVadWindowConfig.js';
import {
  HALL_MISSING_PAIR_NOTE,
  HALL_NO_SPEECH_STATUS_LABEL,
  HALL_NO_SPEECH_TRANSCRIPT,
  buildHallNoSpeechCallUpdate,
  getHallDefaultId,
  getHallInboxPollIntervalMs,
  getHallInboxPrefix,
  getHallRuntimeLimits,
  getTtlPolicyDays,
  isAsrNoSpeechMessage,
  isHallTranscriptNoSpeech,
} from './src/services/hallAudioIngestion.js';
import { createHallSequentialPipelineQueue } from './src/services/hallPipelineQueue.js';
import {
  aggregateDailyCallsReport,
  formatVkDailyReportMessage,
  formatUtcOffsetMinutes,
  getLocalDateParts,
  getTimeZoneOffsetMinutes,
  isDailyReportDue,
  isValidIsoDateString,
  normalizeDailyReportTime,
  resolveReportTimeZone,
  sendVkTextMessage,
  DailyVkReportMetrics,
} from './src/services/vkDailyReport.js';
import { formatVkCallMessage } from './src/services/vkMessageFormatter.js';
import { isYandexAuthConfigured } from './src/services/yandex-auth.js';
import { isGigaChatConfigured, getGigaChatConfigStatus } from './src/services/gigachat-auth.js';
import { hydrateFromS3, scheduleSyncToS3, flushSyncToS3, manualSync, getSyncStatus, getS3SyncPendingState } from './src/services/s3-sync.js';
import {
  createOrMergeBatchQueue,
  recoverInterruptedBatchQueue,
  markBatchItemStarted,
  markBatchItemCompleted,
  markBatchItemFailed,
  finalizeBatchQueueIfDone,
} from './src/services/batchQueue.js';
import { generateCallAuditPdf, generatePeriodStatsPdf, generateCallsTablePdf, PeriodStatsReportData } from './src/services/pdfReport.js';
import { generateCallCsv, generateCallsTableCsv, generatePeriodStatsCsv } from './src/services/csvExport.js';
import { deduplicateCalls, computeHallSttBillingStats } from './src/services/callUtils.js';
import {
  getWcgpAccounts,
  getWcgpGroups,
  makeWcgpCall,
  getWcgpHistory,
  parseWcgpDate,
  normalizeWcgpDomain,
  normalizeWcgpRecordUrl,
  sendWcgpRequest
} from './src/services/megafonRest.js';

// Setup server environment variables (deployment env + .env + persistent runtime .env)
loadServerEnvironment();

// Обязательный глобальный тайм-аут по умолчанию для всех исходящих HTTP-вызовов
axios.defaults.timeout = 30000;

// Ensure compatibility with Russian domestic TLS certificates (Минцифры / Megafon / GigaChat)
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const resolvedDirname = typeof __dirname !== 'undefined' ? __dirname : process.cwd();

const app = express();
const PORT = 3000;

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Auth & Admin Routers
app.use('/api/auth', authRouter);
app.use('/api/admin/users', adminUsersRouter);
app.use('/api/admin', adminRouter);

// 152-ФЗ Consents & Settings Routers
app.use('/api/consents', consentsRouter);
app.use('/api/settings', settingsRouter);

// Paths
const DATA_FILE = process.env.DATA_PATH || path.join(process.cwd(), 'data', 'data-store.json');
const DATA_DIR = path.dirname(DATA_FILE);
const RESTART_DIAG_FILE = path.join(DATA_DIR, 'last-restart-reason.json');
const RUNNING_PID_FILE = path.join(DATA_DIR, 'server-running.pid');
const SEED_FILE = path.join(process.cwd(), 'data-store.seed.json');
const FALLBACK_FILE = path.join(process.cwd(), 'data-store.json');
const DIST_PATH = path.join(process.cwd(), 'dist');

// Unified helper to construct full encrypted snapshot for S3 timeweb.cloud
function getFullDataForSync() {
  const db = readStoreSync();
  const consentStore = readConsentStoreSync();
  return {
    calls: db.calls || [],
    logs: db.logs || [],
    config: db.config || {},
    users: db.users || [],
    consents: consentStore.consents || [],
    access_log: db.access_log || [],
    batchQueue: db.batchQueue || undefined,
    halls: db.halls,
    hallSources: db.hallSources,
    hallSegments: db.hallSegments,
    hallUnsorted: db.hallUnsorted,
    hallDailyStats: db.hallDailyStats,
  };
}

// Local Database initialization (always derived from server environment variables)
const DEFAULT_CONFIG: SystemConfig = getDefaultConfig();

export function getEffectiveSalonName(cfg?: SystemConfig): string {
  const envSalonName = getEnvValue('SALON_NAME');
  if (cfg) {
    return resolveSalonName({
      envSalonName,
      configSalonName: cfg.salonName,
      credentialsSalonName: cfg.credentials?.salonName,
    });
  }
  try {
    const db = readDb();
    return resolveSalonName({
      envSalonName,
      configSalonName: db.config?.salonName,
      credentialsSalonName: db.config?.credentials?.salonName,
    });
  } catch {
    return resolveSalonName({ envSalonName });
  }
}

const DEFAULT_LOGS: LogEntry[] = [
  {
    id: 'log-1',
    timestamp: new Date(Date.now() - 3600000 * 2).toISOString(),
    type: 'info',
    module: 'system',
    message: 'Сервер аналитики звонков успешно запущен'
  },
  {
    id: 'log-2',
    timestamp: new Date(Date.now() - 3600000).toISOString(),
    type: 'info',
    module: 'megafon',
    message: 'Интеграция с АТС Мегафон активна. Ожидание входящих вебхуков по адресу /api/calls/webhook'
  }
];

const SEED_CALLS: CallRecord[] = [
  {
    call_id: 'megafon-call-89101',
    timestamp: new Date(Date.now() - 3600000 * 4).toISOString(),
    duration_seconds: 145,
    model_used: 'GigaChat:Lite',
    audio_url: 'https://cp.megafon.ru/record/megafon-call-89101.mp3',
    client_name: 'Елена Кузнецова (3344)',
    operator_name: 'Мария (администратор)',
    status: 'completed',
    is_demo: true,
    transcript: `Менеджер: Добрый день! Салон красоты "Лик 28", меня зовут Мария. Чем я могу вам помочь?\nКлиент: Здравствуйте. Я бы хотела записаться на аппаратный маникюр с покрытием шеллак на завтра на вечер.\nМенеджер: Да, конечно, Елена. Завтра на вечер есть свободное время на 18:30 и на 20:00. Какой мастер вам больше нравится — Кристина или Анна?\nКлиент: Давайте к Кристине на 18:30. Сколько это будет стоить?\nМенеджер: Аппаратный маникюр с покрытием у Кристины стоит 2100 рублей. По времени займет около полутора часов. Записываю вас на завтра на 18:30.\nКлиент: Отлично, спасибо большое!\nМенеджер: Пожалуйста! За полчаса до визита мы пришлем вам напоминание в WhatsApp. Ждем вас!`,
    summary: 'Суть обращения: услуга — аппаратный маникюр с шеллаком, дата — завтра, время — 18:30, мастер — Кристина. Пересказ диалога: Клиентка позвонила в салон с намерением записаться на аппаратный маникюр с покрытием шеллак на завтрашний вечер. Администратор Мария поприветствовала гостью и предложила слоты на 18:30 и 20:00 у мастеров Кристины и Анны. Клиентка выбрала время 18:30 к мастеру Кристине и уточнила цену процедуры. Администратор подтвердила запись, озвучила стоимость 2100 рублей и пообещала выслать напоминание в WhatsApp. Вывод: Администратор Мария оперативно предложила свободные слоты (18:30 и 20:00). Клиент согласовала визит на 18:30 к мастеру Кристине; запись успешно оформлена, обещано напоминание в WhatsApp.',
    booking_status: 'согласие',
    key_facts: {
      is_dispute: false,
      dispute_reason: null,
      promises: ['Прислать напоминание в WhatsApp за полчаса до визита'],
      tone_client: 'нейтральный',
      tone_manager: 'спокойный',
      call_outcome: 'запись',
      booking_status: 'согласие',
      client_issue: 'Запись на аппаратный маникюр с покрытием шеллак',
      service: 'аппаратный маникюр с покрытием шеллак',
      date: 'завтра',
      time: '18:30',
      master: 'Кристина'
    },
    trigger_phrases: [],
    operator_mistakes: [
      'Администратор не предложил сопутствующие процедуры к маникюру (снятие старого покрытия, дизайн или спа-уход).'
    ],
    recommendations: [
      'Отличная работа оператора, вежливость на высоком уровне.',
      'Рекомендуется уточнять необходимость снятия покрытия и предлагать сопутствующие процедуры (дизайн, спа-уход, парафинотерапия).'
    ],
    operator_score: 9,
    operator_comment: 'Мария продемонстрировала отличные навыки вежливого общения, быстро ответила на вопросы по цене и длительности, зафиксировала договоренности и пообещала напоминание.',
    next_steps: [
      'Внести подтвержденную запись Елены в CRM Yclients: маникюр с шеллаком, завтра 18:30 к мастеру Кристине',
      'Отправить клиенту подтверждение записи и схему проезда в WhatsApp',
      'Установить напоминание за 30 минут до визита'
    ],
    next_steps_items: [
      { id: 'step-89101-1', text: 'Внести подтвержденную запись Елены в CRM Yclients: маникюр с шеллаком, завтра 18:30 к мастеру Кристине', completed: true },
      { id: 'step-89101-2', text: 'Отправить клиенту подтверждение записи и схему проезда в WhatsApp', completed: false },
      { id: 'step-89101-3', text: 'Установить напоминание за 30 минут до визита', completed: false }
    ],
    next_steps_generated_at: new Date(Date.now() - 3600000 * 3.5).toISOString()
  },
  {
    call_id: 'megafon-call-89102',
    timestamp: new Date(Date.now() - 3600000 * 3).toISOString(),
    duration_seconds: 180,
    model_used: 'GigaChat:Lite',
    audio_url: 'https://cp.megafon.ru/record/megafon-call-89102.mp3',
    client_name: 'Анна Васильева (6677)',
    operator_name: 'Дмитрий (менеджер)',
    status: 'completed',
    is_demo: true,
    transcript: `Клиент: Здравствуйте! Мне пришло сообщение, что моя запись к косметологу на сегодня отменена! Вы издеваетесь? Я уже еду к вам!\nМенеджер: Здравствуйте! Приносим свои глубочайшие извинения. Дело в том, что мастер экстренно заболел, и мы физически не можем провести процедуру прямо сейчас.\nКлиент: Я уже второй раз к вам записываюсь, и вы вечно отменяете! Мне это абсолютно не подходит! Я трачу свое время на дорогу!\nМенеджер: Мы прекрасно вас понимаем и искренне сожалеем. Давайте мы подберем вам другого топ-мастера на удобное время со скидкой 30% на процедуру в качестве компенсации?\nКлиент: Ладно. А когда есть свободное время у другого мастера?\nМенеджер: Завтра в 12:00 или в 15:00 есть окна у Ирины, она ведущий специалист. И мы сделаем вам скидку.\nКлиент: Хорошо, давайте завтра на 12:00 к Ирине.\nМенеджер: Отлично, записала вас на завтра на 12:00 к Ирине. Мы перезвоним вам сегодня вечером, чтобы подтвердить, что все в силе, и зафиксируем скидку 30%. Еще раз извините за неудобства.`,
    summary: 'Суть обращения: услуга — прием косметолога, дата — завтра, время — 12:00, мастер — Ирина. Пересказ диалога: Клиентка обратилась в салон с резкой претензией по поводу внезапной отмены записи к косметологу день-в-день. Менеджер Дмитрий принес искренние извинения, объяснил причину форс-мажора болезнью мастера и предложил компенсационную скидку 30%. В качестве решения сотрудник подобрал ближайшее удобное окно на завтра в 12:00 к ведущему специалисту Ирине. Клиентка согласилась на предложенный перенос, после чего администратор зафиксировал новую запись со скидкой. Вывод: Клиент выразила претензию из-за отмены визита день-в-день по причине болезни мастера. Менеджер Дмитрий применил амортизацию и согласовал перенос визита на завтра к ведущему специалисту Ирине со скидкой 30%; запись подтверждена.',
    booking_status: 'согласие',
    key_facts: {
      is_dispute: true,
      dispute_reason: 'Клиент недоволен отменой записи день-в-день',
      promises: ['Предоставить скидку 30% на процедуру у косметолога Ирины', 'Перезвонить сегодня вечером для подтверждения записи'],
      tone_client: 'недовольный',
      tone_manager: 'спокойный',
      call_outcome: 'запись',
      booking_status: 'согласие',
      client_issue: 'Отмена записи день-в-день / перенос к косметологу',
      service: 'прием косметолога',
      date: 'завтра',
      time: '12:00',
      master: 'Ирина'
    },
    trigger_phrases: [
      'Вы издеваетесь? Я уже еду к вам!',
      'Я уже второй раз к вам записываюсь, и вы вечно отменяете!',
      'Мне это абсолютно не подходит! Я трачу свое время на дорогу!'
    ],
    operator_mistakes: [
      'Недостаточно оперативное переключение в режим активного слушания при претензии',
      'Не зафиксированы четкие сроки разрешения претензии клиента'
    ],
    recommendations: [
      'Менеджер хорошо справился со снижением градуса конфликта с помощью скидки.',
      'В будущем следует уведомлять клиентов об отменах минимум за 3-4 часа, чтобы избежать подобных инцидентов.'
    ],
    operator_score: 8,
    operator_comment: 'Дмитрий был спокоен, не перебивал клиента, применил технику амортизации и быстро предложил решение с компенсацией в виде скидки 30%. Упущен 1 балл из-за того, что звонок не был совершен проактивно до выезда клиента.',
    next_steps: [
      'Зафиксировать перенос записи к косметологу Ирине на завтра в 12:00 со скидкой 30%',
      'Перезвонить клиентке Анне сегодня вечером (до 20:00) для подтверждения договоренности',
      'Передать информацию об инциденте управляющему для контроля качества сервиса'
    ],
    next_steps_items: [
      { id: 'step-89102-1', text: 'Зафиксировать перенос записи к косметологу Ирине на завтра в 12:00 со скидкой 30%', completed: true },
      { id: 'step-89102-2', text: 'Перезвонить клиентке Анне сегодня вечером (до 20:00) для подтверждения договоренности', completed: false },
      { id: 'step-89102-3', text: 'Передать информацию об инциденте управляющему для контроля качества сервиса', completed: false }
    ],
    next_steps_generated_at: new Date(Date.now() - 3600000 * 2.5).toISOString()
  },
  {
    call_id: 'megafon-call-89103',
    timestamp: new Date(Date.now() - 3600000 * 1.5).toISOString(),
    duration_seconds: 210,
    model_used: 'GigaChat:Lite',
    audio_url: 'https://cp.megafon.ru/record/megafon-call-89103.mp3',
    client_name: 'Ольга Смирнова (551500)',
    client_phone: '+79165551500',
    client_phone_masked: '****551500',
    operator_name: 'Светлана (администратор)',
    status: 'completed',
    is_demo: true,
    transcript: `Обращаем ваше внимание, разговор может быть записан. Здравствуйте, вы позвонили в салон Фэшн Лук Студио? Мы очень рады, что вы позвонили именно нам в целях повышения качества обслуживания разговор.\nКлиент: Алло, здравствуйте, скажите, пожалуйста?\nМенеджер: На какое число хотели бы записаться?\nКлиент: Вас плохо слышно, можете еще раз повторить. Пожалуйста, думала, суббота или воскресенье актуально будет.\nМенеджер: Могли бы предложить запись 8 ноября в воскресенье к Егоровой Арине, есть свободное время?\nКлиент: Угу сейчас секунду. 15 0 0\nМенеджер: Или в 19 0 0 к Егоровой Арине?\nКлиент: Давайте 15 0 0.\nМенеджер: А вот на маникюр можно как то попасть.\nКлиент: Можем предложить как раз запись в 13 0 0 на маникюр с покрытием и далее после маникюра сразу на педикюр с покрытием.\nМенеджер: А сколько всего 13 0 0 8 ноября с покрытием у Арина по стоимости 1000?\nКлиент: Надо бы, да?\nМенеджер: Нет, спасибо.\nКлиент: С покрытием, верно?\nМенеджер: Да,\nКлиент: Только педикюр, верно?\nМенеджер: Да,\nКлиент: Педикюр с покрытием Арина по стоимости 2000 р.\nМенеджер: Угу, хорошо?\nКлиент: Там укрепление как раз тоже, да?\nМенеджер: Да, укрепление входит, мы сможем вас записать после оплаты бронирования времени в размере 50% от стоимости услуги.\nКлиент: Потому что видим, что 1000 р там нужно.\nМенеджер: По номеру телефона на Озон банк.\nКлиент: Угу, хорошо?\nМенеджер: Хорошо, тогда направим сейчас вам реквизиты после того, как вы оплатите бронирование времени, мы вас запишем на 8 ноября, ага?\nКлиент: В 15 0 0 к Арине.\nМенеджер: Хорошо, сейчас можно будет внести, да?\nКлиент: Да, сейчас направим вам. Мы вам в обычных сообщениях отправим.`,
    summary: 'Суть обращения: услуга — маникюр и педикюр с покрытием, дата — 8 ноября в воскресенье, время — 15:00, мастер — Егорова Арина. Пересказ диалога: Клиентка позвонила в салон с вопросом о записи на выходные дни. Администратор предложила время 8 ноября в воскресенье к мастеру Егоровой Арине на 15:00 или 19:00. Клиентка выбрала 15:00, согласовала комплекс услуг маникюра и педикюра с укреплением и покрытием за 2000 рублей. Администратор озвучила условие предоплаты бронирования 50% (1000 руб.) по номеру телефона на Озон банк и пообещала направить реквизиты в сообщении. Вывод: Запись предварительно согласована на 8 ноября в 15:00 к мастеру Егоровой Арине. Ожидается внесение предоплаты 1000 руб. по реквизитам Озон банка.',
    booking_status: 'согласие',
    key_facts: {
      is_dispute: false,
      dispute_reason: null,
      promises: ['Направить реквизиты Озон банк для бронирования времени в SMS-сообщении', 'Записать на 8 ноября в 15:00 к Егоровой Арине после оплаты 50%'],
      tone_client: 'позитивный',
      tone_manager: 'спокойный',
      call_outcome: 'запись',
      booking_status: 'согласие',
      client_issue: 'Запись на маникюр и педикюр с покрытием к Егоровой Арине',
      service: 'маникюр и педикюр с покрытием',
      date: '8 ноября в воскресенье',
      time: '15:00',
      master: 'Егорова Арина'
    },
    trigger_phrases: [],
    operator_mistakes: [],
    recommendations: [
      'Отличная консультация, администратор четко обозначила условия бронирования.',
      'Рекомендуется проконтролировать поступление предоплаты в течение 30 минут.'
    ],
    operator_score: 9,
    operator_comment: 'Администратор Светлана доброжелательно проконсультировала гостью, подобрала комплекс услуг маникюр + педикюр к топ-мастеру Егоровой Арине, озвучила правила бронирования и реквизиты.',
    next_steps: [
      'Направить клиенту реквизиты Озон банк по номеру телефона для внесения бронирования (1000 руб.)',
      'Проверить поступление предоплаты 50% и зафиксировать бронь в расписании на 8 ноября в 15:00 к Егоровой Арине',
      'Выслать клиенту подтверждающее SMS с точным адресом салона Фэшн Лук Студио и временем визита'
    ],
    next_steps_items: [
      { id: 'step-89103-1', text: 'Направить клиенту реквизиты Озон банк по номеру телефона для внесения бронирования (1000 руб.)', completed: false },
      { id: 'step-89103-2', text: 'Проверить поступление предоплаты 50% и зафиксировать бронь в расписании на 8 ноября в 15:00 к Егоровой Арине', completed: false },
      { id: 'step-89103-3', text: 'Выслать клиенту подтверждающее SMS с точным адресом салона Фэшн Лук Студио и временем визита', completed: false }
    ],
    next_steps_generated_at: new Date(Date.now() - 3600000 * 1.2).toISOString()
  }
];

// Helper to read database (Encrypted AES-256-GCM via 152-ФЗ store)
function readDb() {
  return readStoreSync();
}

// Helper to write database (Encrypted AES-256-GCM via 152-ФЗ store)
function writeDb(data: any) {
  try {
    writeStore(data).catch(err => console.error('[Encrypted Store Write Error]', err));
    scheduleSyncToS3(getFullDataForSync);
  } catch (err) {
    console.error('Error writing database file:', err);
  }
}

// Helper to append a system log
function appendLog(
  type: LogEntry['type'],
  module: LogEntry['module'],
  message: string,
  details?: string
) {
  const db = readDb();
  const newLog: LogEntry = {
    id: `log-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    timestamp: new Date().toISOString(),
    type,
    module,
    message,
    details
  };
  db.logs.unshift(newLog);
  // Keep last 150 logs
  if (db.logs.length > 150) {
    db.logs = db.logs.slice(0, 150);
  }
  writeDb(db);
  return newLog;
}

// Real-time SSE Clients registry for Toast notifications (Admins & Managers)
interface SseNotificationClient {
  id: string;
  role: UserRole;
  res: express.Response;
}
const sseNotificationClients = new Map<string, SseNotificationClient>();

function broadcastNotification(notification: SystemNotification) {
  const data = JSON.stringify(notification);
  for (const [clientId, client] of sseNotificationClients.entries()) {
    // Deliver toasts strictly to admins and managers per requirement
    if (client.role === 'admin' || client.role === 'manager') {
      try {
        client.res.write(`event: notification\ndata: ${data}\n\n`);
      } catch (err) {
        sseNotificationClients.delete(clientId);
      }
    }
  }
}

// Generate, persist, and broadcast Toast Notification when a call is analyzed
function notifyCallAnalyzed(call: CallRecord): SystemNotification {
  const db = readDb();
  if (!Array.isArray(db.notifications)) {
    db.notifications = [];
  }

  const isDispute = !!call.key_facts?.is_dispute;
  const isBooked = call.booking_status === 'согласие' || call.key_facts?.call_outcome === 'запись';
  const isFailed = call.status === 'failed';
  const isMissed = call.status === 'missed';

  let type: NotificationType = 'call_analyzed';
  let title = 'Завершен анализ звонка';
  if (isDispute) {
    type = 'dispute_detected';
    title = '⚠️ Зафиксирован спор в диалоге';
  } else if (isBooked) {
    type = 'booking_confirmed';
    title = '✓ Успешная запись клиента';
  } else if (isFailed) {
    type = 'call_failed';
    title = '✕ Ошибка обработки звонка';
  } else if (isMissed) {
    type = 'call_analyzed';
    title = '📞 Пропущенный вызов';
  }

  const message = call.summary || (isFailed ? 'Не удалось выполнить транскрибацию или анализ' : 'Диалог проанализирован');

  const notif: SystemNotification = {
    id: `notif-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    call_id: call.call_id,
    timestamp: new Date().toISOString(),
    type,
    title,
    message,
    client_name: call.client_name || 'Клиент',
    client_phone_masked: call.client_phone_masked,
    operator_name: call.operator_name || 'Оператор',
    operator_score: call.operator_score,
    booking_status: call.booking_status || call.key_facts?.booking_status,
    is_dispute: isDispute,
    duration_seconds: call.duration_seconds,
    model_used: call.model_used,
    read: false
  };

  db.notifications.unshift(notif);
  if (db.notifications.length > 150) {
    db.notifications = db.notifications.slice(0, 150);
  }
  writeDb(db);

  broadcastNotification(notif);
  appendLog('info', 'system', `Всплывающее оповещение для менеджеров: [${call.call_id}] ${title} (${call.client_name || 'Клиент'})`);
  return notif;
}

// Helper function to normalize and fix salon brand name spelling variants
function normalizeSalonNames(text: string, customSalonName?: string): string {
  if (!text || typeof text !== 'string') return text;
  const currentSalon = customSalonName || getEffectiveSalonName();
  
  let result = text
    // Replace erroneous variants like "Ликс 28", "Ликс28", "Лик28", "Лик-28", "Лик двадцать восемь", "Лайк 28", "Лайк28", "Лиг 28", "Элик 28"
    .replace(/(?:салон(?:а|е|у|ом|ы)?\s+красоты\s+)?(?:\bлик(?:с|з)?\s*28\b|\bлик(?:с|з)?28\b|\bлик-28\b|\bлик\s+двадцать\s+восемь\b|\bлайк\s*28\b|\bлиг\s*28\b|\bэлик\s*28\b)/gi, (match) => {
      const lower = match.toLowerCase();
      if (lower.includes('салон')) {
        if (lower.includes('салона')) return `салона красоты «${currentSalon}»`;
        if (lower.includes('салоне')) return `салоне красоты «${currentSalon}»`;
        if (lower.includes('салону')) return `салону красоты «${currentSalon}»`;
        if (lower.includes('салоном')) return `салоном красоты «${currentSalon}»`;
        return `салон красоты «${currentSalon}»`;
      }
      return `«${currentSalon}»`;
    })
    .replace(/\bЛикс\s*28\b/gi, currentSalon)
    .replace(/\bЛикс28\b/gi, currentSalon)
    .replace(/\bЛик28\b/gi, currentSalon)
    .replace(/\bЛайк\s*28\b/gi, currentSalon)
    .replace(/\bЛик двадцать восемь\b/gi, currentSalon);

  // Remove false-positive criticisms where AI hallucinates that the salon name is an incorrect name
  result = result
    .replace(/озвучила наименование салона [«"][^»"]+[»"] вместо регламентированного [«"][^»"]+[»"]/gi, `озвучила регламентированное наименование салона «${currentSalon}»`)
    .replace(/назвала салон [«"][^»"]+[»"] вместо регламентированного [«"][^»"]+[»"]/gi, `назвала регламентированное наименование салона «${currentSalon}»`)
    .replace(new RegExp(`Проверить соответствие приветствия стандартам бренда [«"][^»"]+[»"] \\(администратор назвала салон [«"][^»"]+[»"]\\)\\.?`, 'gi'), '')
    .replace(/Если бренд изменился или это партнерская сеть, необходимо строго следовать единому речевому стандарту\.?/gi, '');

  return result;
}

// Helper function to detect and sanitize auto-responder/voicemail/busy line hallucinations or invalid empty analyses
function sanitizeAnalysisResults(parsed: Partial<CallRecord>, transcriptInput?: string): Partial<CallRecord> {
  if (!parsed) return parsed;

  const rawTranscript = (parsed.transcript || transcriptInput || '').toLowerCase();
  const summary = (parsed.summary || '').toLowerCase();
  const comment = (parsed.operator_comment || '').toLowerCase();

  // Auto-responder / Voicemail / Answering Machine / System voice / Busy line indicators
  const autoResponderKeywords = [
    'абонент сейчас не может ответить',
    'абонент временно недоступен',
    'попробуйте перезвонить поднее',
    'попробуйте перезвонить позже',
    'перезвоните позднее',
    'перезвоните позже',
    'оставьте сообщение после сигнала',
    'звуковой сигнал',
    'сработал автоответчик',
    'вас приветствует автоответчик',
    'автоответчик:',
    'автоинформатор',
    'автоинформатора',
    'системное сообщение',
    'неправильно набран номер',
    'аппарат абонента выключен',
    'линия занята',
    'абонент занят',
    'привет, линия занята',
    'занято',
    'номер занят',
    'все операторы заняты',
    'все линии заняты',
    'линия недоступна',
    'короткие гудки',
    'сброс звонка',
    'вызов завершен'
  ];

  let isAutoResponder = false;
  for (const kw of autoResponderKeywords) {
    if (rawTranscript.includes(kw) || summary.includes(kw) || comment.includes(kw)) {
      isAutoResponder = true;
      break;
    }
  }

  // Detect hallucinated order/service conversation ONLY when transcript is actually an explicit auto-responder and has no dialog
  const cleanT = (parsed.transcript || transcriptInput || '').trim();
  const cleanTLower = cleanT.toLowerCase();
  
  // Check if transcript contains dialogue:
  const hasHumanDialog = (cleanTLower.includes('клиент:') || cleanTLower.includes('покупатель:') || cleanTLower.includes('абонент:')) ||
                         (cleanTLower.includes('менеджер:') || cleanTLower.includes('администратор:') || cleanTLower.includes('оператор:'));

  const isExplicitAnsweringMachine = 
    rawTranscript.includes('оставьте сообщение') ||
    rawTranscript.includes('абонент не может ответить') ||
    rawTranscript.includes('абонент временно недоступен') ||
    rawTranscript.includes('привет, линия занята') ||
    (rawTranscript.includes('номер занят') && cleanT.length < 80);

  if (isExplicitAnsweringMachine && cleanT.length < 120 && !hasHumanDialog) {
    let actualText = parsed.transcript && parsed.transcript !== 'Аудиозапись телефонного разговора.'
      ? parsed.transcript
      : (transcriptInput || 'Привет, линия занята');

    if (rawTranscript.includes('линия занята') || rawTranscript.includes('занято')) {
      actualText = 'Система: Привет, линия занята';
    } else if (!actualText.startsWith('Автоответчик:') && !actualText.startsWith('Система:')) {
      actualText = `Автоответчик: ${actualText}`;
    }

    console.log(`[Фильтр Галлюцинаций] Выявлен автоответчик/занятая линия/короткий системный вызов (${cleanT.length} симв.). Применена очистка от галлюцинаций.`);

    return {
      ...parsed,
      transcript: actualText,
      summary: `Разговор не состоялся: на линии занято, сработал автоответчик или системный автоинформатор.`,
      key_facts: {
        is_dispute: false,
        dispute_reason: null,
        promises: [],
        tone_client: 'нейтральный',
        tone_manager: 'нейтральный',
        call_outcome: 'занято / автоответчик',
        client_issue: 'Занято / Автоответчик / Короткий вызов'
      },
      trigger_phrases: [],
      operator_score: null,
      operator_comment: 'Разговор с клиентом не состоялся: на линии занято или сработал автоответчик. Оценка оператора не выставляется.',
      recommendations: ['Повторить попытку вызова клиенту позже.']
    };
  }

  // Normalize salon brand name in all generated fields
  const normalized: Partial<CallRecord> = {
    ...parsed,
    transcript: parsed.transcript ? normalizeSalonNames(parsed.transcript) : parsed.transcript,
    summary: parsed.summary ? normalizeSalonNames(parsed.summary) : parsed.summary,
    operator_comment: parsed.operator_comment ? normalizeSalonNames(parsed.operator_comment) : parsed.operator_comment,
    recommendations: Array.isArray(parsed.recommendations)
      ? parsed.recommendations.map(r => normalizeSalonNames(r)).filter(r => r && r.trim().length > 0)
      : parsed.recommendations,
    trigger_phrases: Array.isArray(parsed.trigger_phrases)
      ? parsed.trigger_phrases.map(t => normalizeSalonNames(t))
      : parsed.trigger_phrases
  };

  if (normalized.key_facts) {
    normalized.key_facts = {
      ...normalized.key_facts,
      client_issue: normalized.key_facts.client_issue ? normalizeSalonNames(normalized.key_facts.client_issue) : normalized.key_facts.client_issue,
      promises: Array.isArray(normalized.key_facts.promises) ? normalized.key_facts.promises.map(p => normalizeSalonNames(p)) : normalized.key_facts.promises
    };
  }

  return normalized;
}

// Robust helper function to extract and parse JSON from LLM responses safely
function extractAndParseLLMJson(rawText: string, transcriptInput: string, moduleName: string): Partial<CallRecord> {
  if (!rawText || typeof rawText !== 'string' || !rawText.trim()) {
    appendLog('warning', moduleName as any, 'ИИ вернул пустой ответ. Применена резервная аналитика.');
    return getFallbackAnalysis(transcriptInput, 'Пустой ответ от ИИ модели');
  }

  const trimmed = rawText.trim();

  // 1. Try direct JSON parse first
  try {
    const directParsed = JSON.parse(trimmed);
    if (typeof directParsed === 'object' && directParsed !== null && (directParsed.transcript || directParsed.summary || directParsed.key_facts)) {
      return sanitizeAnalysisResults(directParsed, transcriptInput);
    }
  } catch {
    // Proceed to extraction strategies
  }

  // 2. Extract from markdown code fences ```json ... ``` or ``` ... ```
  let candidate = trimmed;
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch && fenceMatch[1]) {
    candidate = fenceMatch[1].trim();
  }

  // 3. Extract content between first '{' and last '}'
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    candidate = candidate.substring(firstBrace, lastBrace + 1);
  }

  try {
    const parsed = JSON.parse(candidate);
    if (typeof parsed === 'object' && parsed !== null) {
      return sanitizeAnalysisResults(parsed, transcriptInput);
    }
  } catch {
    // Attempt cleaning trailing commas or control characters
    try {
      const sanitized = candidate
        .replace(/,\s*([}\]])/g, '$1')
        .replace(/[\u0000-\u001F\u007F-\u009F]/g, '');
      const parsedSanitized = JSON.parse(sanitized);
      if (typeof parsedSanitized === 'object' && parsedSanitized !== null) {
        return sanitizeAnalysisResults(parsedSanitized, transcriptInput);
      }
    } catch {
      // Ignore
    }
  }

  // 4. Fallback if LLM returned plain text instead of JSON (e.g., conversational replies or refusals)
  const lowerRaw = rawText.toLowerCase();
  const isRefusal = 
    lowerRaw.includes('предоставьте аудиозапись') ||
    lowerRaw.includes('предоставьте текст') ||
    lowerRaw.includes('без исходных данных') ||
    lowerRaw.includes('не могу сформировать json') ||
    lowerRaw.includes('не могу выполнить анализ') ||
    lowerRaw.includes('не предоставлен текст') ||
    lowerRaw.includes('не предоставлена аудиозапись') ||
    lowerRaw.includes('отсутствует текст') ||
    lowerRaw.includes('нет данных для анализа') ||
    lowerRaw.includes('пришлите текст') ||
    lowerRaw.includes('пришлите аудио') ||
    lowerRaw.includes('пожалуйста, предоставьте') ||
    lowerRaw.includes('исходные данные не предоставлены');

  if (isRefusal) {
    appendLog('error', moduleName as any, `ИИ вернул отказ из-за отсутствия исходных данных диалога: ${rawText.substring(0, 120)}...`);
    return getFallbackAnalysis(transcriptInput, `Модель ИИ запросила исходные данные: ${rawText.substring(0, 180)}`);
  }

  appendLog('warning', moduleName as any, `ИИ вернул ответ в виде неструктурированного текста.`);
  return getFallbackAnalysis(transcriptInput, `ИИ вернул неструктурированный текст вместо JSON: ${rawText.substring(0, 150)}`);
}

// В приложении используются исключительно российские модели (Сбер GigaChat, Yandex Cloud)

// Helper to check if a call record failed due to technical/limitation error and needs reanalysis
function isTechnicalFailedCall(call: any): boolean {
  if (!call) return false;
  // If call duration is 0 or it is a missed call, or it is already managed by the dedicated ASR retry queue, do not hijack it.
  if (
    call.duration_seconds === 0 ||
    call.is_answered === false ||
    call.status === 'missed' ||
    call.status === 'needs_transcription' ||
    call.status === 'no_speech' ||
    call.requires_confirmation === true ||
    call.asr_fail_reason === 'service_unavailable'
  ) {
    return false;
  }

  // Prevent endless retry loops: limit to max 2 retries and 2 hours cooldown
  const retryCount = call.retry_count || 0;
  if (retryCount >= 2) {
    return false;
  }

  if (call.last_retry_at) {
    const lastRetryMs = new Date(call.last_retry_at).getTime();
    if (Date.now() - lastRetryMs < 7200000) { // 2 hours cooldown between retries
      return false;
    }
  }

  if (call.status === 'failed' || call.status === 'error') {
    return true;
  }
  const transcript = (call.transcript || '').toLowerCase();
  const summary = (call.summary || '').toLowerCase();
  const comment = (call.operator_comment || '').toLowerCase();

  const failureTerms = [
    'исчерпан лимит',
    'превышена квота',
    'лимит токенов',
    'не удавалось скачать',
    'не удалось скачать',
    'отсутствует ключ',
    'ошибка ии-анализа',
    'анализ звонка заблокирован из-за ошибки',
    'загрузка аудиозаписи...',
    'обработка аудио...',
    'аудиозапись не была загружена',
    'стенограмма отсутствует',
    'запись разговора и стенограмма отсутствуют',
    'технической причине',
    'ошибка вызова',
    'ошибка во время анализа',
    'предоставьте аудиозапись',
    'без исходных данных',
    'не могу сформировать json'
  ];

  for (const term of failureTerms) {
    if (transcript.includes(term) || summary.includes(term) || comment.includes(term)) {
      return true;
    }
  }

  if (!call.transcript || call.transcript.trim().length < 10) {
    return true;
  }

  return false;
}

// Helper to inspect parsed result for technical failure markers
function isTechnicalErrorResult(res: Partial<CallRecord>): boolean {
  if (!res) return true;
  if (res.status === 'no_speech') return false;
  if (res.error_message && String(res.error_message).trim().length > 0) {
    return true;
  }
  const transcript = (res.transcript || '').toLowerCase();
  const summary = (res.summary || '').toLowerCase();
  const comment = (res.operator_comment || '').toLowerCase();

  const errTerms = [
    'исчерпан лимит',
    'превышена квота',
    'лимит токенов',
    'не удавалось скачать',
    'отсутствует ключ',
    'не настроен',
    'ошибка распознавания',
    'ошибка ии-анализа',
    'анализ звонка заблокирован из-за ошибки',
    'отсутствует api ключ',
    'ошибка вызова',
    'таймаут подключения',
    'http 4',
    'http 5',
    'предоставьте аудиозапись',
    'без исходных данных',
    'не могу сформировать json',
    'запросила исходные данные'
  ];

  for (const term of errTerms) {
    if (transcript.includes(term) || summary.includes(term) || comment.includes(term)) {
      return true;
    }
  }
  return false;
}

// Single model call attempt with GigaChat & 152-ФЗ Anonymization
async function executeSingleModelAttempt(
  model: ModelType | GigaChatModel,
  cleanTranscript: string,
  _audioBase64?: { data: string; mimeType: string },
  callTimestamp?: string
): Promise<{ success: boolean; result?: Partial<CallRecord>; errorReason?: string }> {
  try {
    const anonymizedText = anonymizeTranscript(cleanTranscript);
    let gigaModel: GigaChatModel = 'GigaChat:Ultra';
    if (model === 'GigaChat:Pro' || model === 'GigaChat:Max' || model === 'GigaChat:Lite' || model === 'GigaChat:Ultra') {
      gigaModel = model;
    }
    const db = readDb();
    const salonName = getEffectiveSalonName(db.config);
    const customPrompt = db.config?.customSystemPrompt || db.config?.credentials?.customSystemPrompt;
    appendLog('info', 'gigachat', `Отправка запроса на анализ в модель ${gigaModel} (салон «${salonName}»)...`);
    const analysis = await analyzeWithRetry(anonymizedText, gigaModel, (type, msg) => appendLog(type, 'gigachat', msg), undefined, salonName, customPrompt, callTimestamp);
    const feedbackSourceLabel =
      (analysis.feedback_source || 'model') === 'model'
        ? '[Feedback source: model]'
        : `[Feedback source: ${analysis.feedback_source} (причина: ${analysis.feedback_reason || analysis.fallback_reason || 'не указана'})]`;
    appendLog('success', 'gigachat', `Звонок успешно проанализирован моделью ${gigaModel}. [Summary source: ${analysis.summary_source || 'model'}] [Mistakes source: ${analysis.mistakes_source || 'model'}] ${feedbackSourceLabel}`);
    const normalizedTranscript = normalizeSalonNames(analysis.formatted_transcript || cleanTranscript, salonName);
    const spokenOperatorName =
      analysis.spoken_operator_name ||
      analysis.key_facts?.administrator_name ||
      extractAdministratorIntroNameFromTranscript(normalizedTranscript).name ||
      null;
    return {
      success: true,
      result: {
        transcript: normalizedTranscript,
        summary: normalizeSalonNames(analysis.transcript_summary, salonName),
        booking_status: analysis.booking_status || analysis.key_facts?.booking_status,
        spoken_operator_name: spokenOperatorName,
        structured_summary: analysis.structured_summary,
        evaluation: analysis.evaluation,
        criteria_scores: analysis.criteria_scores,
        key_facts: {
          ...analysis.key_facts,
          administrator_name: spokenOperatorName,
          booking_status: analysis.booking_status || analysis.key_facts?.booking_status,
          structured_summary: analysis.structured_summary,
          evaluation: analysis.evaluation,
          criteria_scores: analysis.criteria_scores,
          promises: []
        },
        trigger_phrases: [],
        recommendations: Array.isArray(analysis.recommendations) ? analysis.recommendations : (analysis.recommendations ? [analysis.recommendations] : []),
        operator_score: analysis.operator_score,
        operator_mistakes: analysis.operator_mistakes || [],
        operator_comment: analysis.operator_comment,
        missed_opportunities: analysis.missed_opportunities,
        verification_report: analysis.verification_report,
        verification_flags: analysis.verification_flags,
        summary_source: analysis.summary_source || 'model',
        mistakes_source: analysis.mistakes_source || 'model',
        feedback_source: analysis.feedback_source || 'model',
        feedback_reason: analysis.feedback_reason,
        model_used: gigaModel
      }
    };
  } catch (err: any) {
    appendLog('error', 'gigachat', `Ошибка вызова ИИ: ${err.message}`);
    return { success: false, errorReason: err.message || String(err) };
  }
}

const PENDING_ASR_RETRY_DELAY_MS = 12 * 60 * 1000; // 12 минут (окно 10–15 мин)
const PENDING_ASR_MAX_DEFERRED_ATTEMPTS = 5;
const ASR_HEALTHCHECK_INTERVAL_MS = getAsrSilenceProbeIntervalMs(); // По умолчанию 60 мин (ASR_SILENCE_PROBE_MINUTES) — фоновая проверка 1-сек silence WAV
const ASR_MODEL_ALERT_COOLDOWN_MS = 30 * 60 * 1000; // Защита от спама в VK: не чаще 1 раза в 30 мин
const asrModelAlertLastSentAt = new Map<string, number>();
let consecutiveAsr404Failures = 0;
let asrHad404Outage = false;
let asrPostRecoveryResetActive = false;
let lastAsr404RequestId: string | undefined;

/**
 * Фиксирует восстановление сервиса ASR после 404-сбоя:
 * сбрасывает счётчик подряд 404, активирует сброс начального интервала до 15 мин и очищает cooldown алерта.
 */
function markAsrServiceRecovered(triggerSource: string): boolean {
  const wasInOutage = consecutiveAsr404Failures > 0 || asrHad404Outage;
  consecutiveAsr404Failures = 0;
  asrHad404Outage = false;
  if (wasInOutage) {
    asrPostRecoveryResetActive = true;
    for (const key of Array.from(asrModelAlertLastSentAt.keys())) {
      if (key.startsWith('404-threshold::')) {
        asrModelAlertLastSentAt.delete(key);
      }
    }
    appendLog(
      'success',
      'speechkit',
      `[GigaASR] Сервис расшифровки восстановился (${triggerSource}): интервал повтора сброшен до ${ASR_404_POST_RECOVERY_RESET_MINUTES} мин.`
    );
  }
  return wasInOutage;
}

/**
 * Отправляет администратору уведомление в VK-чат, если модель ASR не найдена (HTTP 404 / model_not_found).
 */
async function notifyAdminAsrModelNotFound(
  modelName: string,
  details?: { callId?: string; fallbackModels?: string[] }
): Promise<{ sent: boolean; skipped?: string; sentAt?: string }> {
  const cleanModel = (modelName || '').trim() || getGigaAmConfig().variant || 'unknown';
  const cacheKey = cleanModel.toLowerCase();
  const now = Date.now();
  const lastSent = asrModelAlertLastSentAt.get(cacheKey);
  if (lastSent && now - lastSent < ASR_MODEL_ALERT_COOLDOWN_MS) {
    return { sent: false, skipped: 'cooldown', sentAt: new Date(lastSent).toISOString() };
  }

  try {
    const db = readDb();
    const token = (
      db.config?.vk?.token ||
      db.config?.credentials?.vkToken ||
      getEnvValue('VK_TOKEN') ||
      ''
    ).trim();
    const chatId = (
      db.config?.vk?.chatId ||
      db.config?.credentials?.vkChatId ||
      getEnvValue('VK_CHAT_ID') ||
      ''
    ).trim();

    if (!token || !chatId) {
      appendLog(
        'warning',
        'vk',
        `[GigaASR Alert] ASR недоступен: модель ${cleanModel} не найдена — уведомление в VK пропущено (не настроены VK_TOKEN / VK_CHAT_ID).`
      );
      return { sent: false, skipped: 'vk_not_configured' };
    }

    const message = formatAsrModelNotFoundVkAlert(cleanModel, {
      callId: details?.callId,
      fallbackModels: details?.fallbackModels,
      salonName: getEffectiveSalonName(db.config),
    });

    const res = await sendVkTextMessage(message, token, chatId);
    if (res.success) {
      asrModelAlertLastSentAt.set(cacheKey, now);
      const sentAt = new Date(now).toISOString();
      appendLog('warning', 'vk', `[GigaASR Alert] Отправлен сигнал администратору в VK: ASR недоступен: модель ${cleanModel} не найдена`);
      return { sent: true, sentAt };
    }
    appendLog(
      'error',
      'vk',
      `[GigaASR Alert] Не удалось отправить уведомление в VK о недоступной модели ${cleanModel}: ${res.error || 'неизвестная ошибка'}`
    );
    return { sent: false, skipped: res.error || 'send_failed' };
  } catch (err: any) {
    appendLog('error', 'vk', `[GigaASR Alert] Ошибка отправки сигнала в VK: ${err?.message || err}`);
    return { sent: false, skipped: err?.message || 'exception' };
  }
}

/**
 * Отправляет алерт администратору в VK-чат при двух подряд HTTP 404 на всех моделях:
 * «ASR недоступен: /v1/audio/transcriptions возвращает 404 для всех моделей.
 *  Звонки накапливаются, будут расшифрованы после восстановления» + последний x-request-id.
 */
async function notifyAdminAsr404Threshold(details: {
  endpointPath?: string;
  requestId?: string;
  modelName?: string;
  fallbackModels?: string[];
  consecutiveFailures: number;
  catalogVerdict?: string;
  catalogSummary?: string;
  callId?: string;
}): Promise<{ sent: boolean; skipped?: string; sentAt?: string }> {
  const endpointPath = (details.endpointPath || '/v1/audio/transcriptions').trim();
  const effectiveRequestId = (details.requestId || lastAsr404RequestId || '').trim() || undefined;
  const cacheKey = `404-threshold::${endpointPath.toLowerCase()}`;
  const now = Date.now();
  const lastSent = asrModelAlertLastSentAt.get(cacheKey);
  if (lastSent && now - lastSent < ASR_MODEL_ALERT_COOLDOWN_MS) {
    return { sent: false, skipped: 'cooldown', sentAt: new Date(lastSent).toISOString() };
  }

  try {
    const db = readDb();
    const token = (
      db.config?.vk?.token ||
      db.config?.credentials?.vkToken ||
      getEnvValue('VK_TOKEN') ||
      ''
    ).trim();
    const chatId = (
      db.config?.vk?.chatId ||
      db.config?.credentials?.vkChatId ||
      getEnvValue('VK_CHAT_ID') ||
      ''
    ).trim();

    if (!token || !chatId) {
      appendLog(
        'warning',
        'vk',
        `[GigaASR Alert] ASR недоступен: ${endpointPath} возвращает 404 для всех моделей, x-request-id: ${effectiveRequestId || 'отсутствует'} (подряд: ${details.consecutiveFailures}) — отправка в VK пропущена (не настроены VK_TOKEN / VK_CHAT_ID).`
      );
      return { sent: false, skipped: 'vk_not_configured' };
    }

    const message = formatAsrServiceUnavailableVkAlert({
      endpointPath,
      requestId: effectiveRequestId,
      modelName: details.modelName,
      fallbackModels: details.fallbackModels,
      consecutiveFailures: details.consecutiveFailures,
      catalogSummary: details.catalogSummary,
      salonName: getEffectiveSalonName(db.config),
    });

    const res = await sendVkTextMessage(message, token, chatId);
    if (res.success) {
      asrModelAlertLastSentAt.set(cacheKey, now);
      const sentAt = new Date(now).toISOString();
      appendLog(
        'warning',
        'vk',
        `[GigaASR Alert] Отправлен алерт администратору в VK (${details.consecutiveFailures} подряд 404): ASR недоступен: ${endpointPath} возвращает 404 для всех моделей, x-request-id: ${effectiveRequestId || 'отсутствует'}`
      );
      return { sent: true, sentAt };
    }
    appendLog(
      'error',
      'vk',
      `[GigaASR Alert] Не удалось отправить алерт в VK о 404 (${endpointPath}): ${res.error || 'неизвестная ошибка'}`
    );
    return { sent: false, skipped: res.error || 'send_failed' };
  } catch (err: any) {
    appendLog('error', 'vk', `[GigaASR Alert] Ошибка отправки алерта 404 в VK: ${err?.message || err}`);
    return { sent: false, skipped: err?.message || 'exception' };
  }
}

// Unified Multi-Provider STT (Yandex SpeechKit / T-Bank VoiceKit / GigaAM v3) + Sber GigaChat LLM Calling Logic with 152-ФЗ Anonymization
async function analyzeCallTextOrAudio(
  requestedModel: string,
  transcriptInput: string,
  audioBase64?: { data: string; mimeType: string },
  audioDownloadFailed: boolean = false,
  callDurationSeconds?: number,
  sttProviderOverride?: SttProvider,
  callTimestamp?: string,
  options?: {
    isManual?: boolean;
    callId?: string;
    isPreparedWav?: boolean;
    deferredAttempt?: number;
    source?: AudioSourceType;
    hallSource?: HallAudioSource;
    roleSource?: 'channels' | 'diarization' | 'device' | 'mixed';
    managerName?: string;
    hallPairBuffers?: {
      rx1?: Buffer;
      rx2?: Buffer;
      rx1DurationHint?: number;
      rx2DurationHint?: number;
    };
    missingPairTrack?: boolean;
    onHallProgress?: (completedSegments: number, totalSegments: number) => void;
    forceAnalyzeNoSpeech?: boolean;
  }
): Promise<Partial<CallRecord>> {
  let cleanTranscript = (transcriptInput || '').trim();
  let usedTranscriptionEngine: string | undefined;
  let hallPipelineNoSpeech = false;
  let sttAttempts = 1;
  let preparedWavBuffer: Buffer | undefined;
  let sttHttpStatus: number | undefined;
  let sttFailReason: string | undefined;
  let sttFailedModel: string | undefined;
  let sttFallbackModelsTried: string[] | undefined;
  let sttRequestId: string | undefined;
  let sttEndpointPath: string | undefined;
  let sttCatalogVerdict: string | undefined;
  let sttCatalogSummary: string | undefined;
  let hallPipelineMeta:
    | {
        role_source?: 'channels' | 'diarization' | 'device' | 'mixed';
        segment_count?: number;
        transcript_incomplete?: boolean;
        failed_segments?: CallRecord['failed_segments'];
        stt_billed_seconds?: number;
        stt_channels_count?: number;
        hall_pair_sync_offset_sec?: number;
        hall_pair_sync_method?: 'control_marker' | 'start_minute' | 'single_track';
        hall_missing_pair_track?: boolean;
        hall_missing_pair_note?: string;
        hall_coverage?: HallAudioCoverageReport;
      }
    | undefined;

  // 0. Strict check: calls under 10 seconds MUST NOT hallucinate dialogue or receive scores
  if (callDurationSeconds !== undefined && callDurationSeconds < 10) {
    const shortReason = `длительность звонка < 10 сек (${callDurationSeconds} сек)`;
    console.warn(`[GigaChat FALLBACK] Анализ выполнен локальным резервом. Причина: ${shortReason}`);
    appendLog('info', 'megafon', `[GigaChat FALLBACK] Анализ выполнен локальным резервом. Причина: ${shortReason}. Оценка оператора не выставляется.`);
    return {
      transcript: cleanTranscript || 'Разговор не состоялся (длительность менее 10 сек, диалог отсутствует).',
      summary: `Разговор не состоялся: длительность вызова ${callDurationSeconds} сек (менее 10 секунд), диалог между оператором и клиентом отсутствует.`,
      booking_status: 'не применимо',
      key_facts: {
        is_dispute: false,
        dispute_reason: null,
        promises: [],
        tone_client: 'нейтральный',
        tone_manager: 'нейтральный',
        call_outcome: 'не состоялся',
        booking_status: 'не применимо',
        client_issue: 'Звонок менее 10 секунд / диалог отсутствует'
      },
      trigger_phrases: [],
      recommendations: ['При необходимости связаться с клиентом повторно.'],
      operator_score: null,
      operator_comment: `Оценка не выставляется: разговор не состоялся (длительность ${callDurationSeconds} сек менее 10 секунд, диалог отсутствует).`,
      summary_source: 'template',
      mistakes_source: 'template',
      feedback_source: 'template',
      fallback_reason: shortReason
    };
  }

  const isInvalidOrErrorTranscript =
    !cleanTranscript ||
    cleanTranscript === 'Загрузка аудиозаписи...' ||
    cleanTranscript === 'Обработка аудио...' ||
    cleanTranscript.startsWith('Аудиозапись не была') ||
    cleanTranscript.startsWith('Стенограмма отсутствует') ||
    cleanTranscript.includes('не содержит разборчивой речи') ||
    cleanTranscript.includes('Стенограмма ожидает') ||
    cleanTranscript.includes('ожидает расшифровки') ||
    cleanTranscript.includes('ожидает распознавания') ||
    cleanTranscript.includes(ASR_CLIENT_FRIENDLY_WAITING_TEXT) ||
    cleanTranscript.includes('после восстановления сервиса расшифровки') ||
    cleanTranscript.includes('не была загружена') ||
    cleanTranscript.includes('исчерпан лимит') ||
    cleanTranscript.includes('лимит токенов') ||
    cleanTranscript.includes('превышена квота') ||
    cleanTranscript.includes('resource_exhausted') ||
    cleanTranscript.includes('rate-limits') ||
    cleanTranscript.includes('Gemini') ||
    cleanTranscript.includes('Ошибка:') ||
    cleanTranscript.includes('Ошибка распознавания') ||
    cleanTranscript.includes('отсутствует диалог') ||
    cleanTranscript.includes('Запись разговора и стенограмма отсутствуют') ||
    cleanTranscript.includes('Разговор не состоялся');

  if (isInvalidOrErrorTranscript) {
    cleanTranscript = '';
  }

  if (audioDownloadFailed && !cleanTranscript) {
    appendLog('error', 'megafon', `Анализ звонка прерван: не удалось скачать аудиозапись с сервера Мегафон.`);
    return getFallbackAnalysis('', 'не удавалось скачать', callDurationSeconds);
  }

  let sttErrorReason = '';
  let attemptedSttProvider: SttProvider = resolveActiveSttProvider(sttProviderOverride);
  const hasHallPairAudio = Boolean(
    options?.source === 'hall' && (options?.hallPairBuffers?.rx1 || options?.hallPairBuffers?.rx2)
  );
  const hasAudio = !!(audioBase64 && audioBase64.data) || hasHallPairAudio;

  // 1. If audio is available and transcript is missing, transcribe via configured Russian STT model
  if (!cleanTranscript && hasAudio) {
    const activeProvider = attemptedSttProvider;
    const activeProviderLabel = getSttProviderLabel(activeProvider);
    if (options?.source === 'hall') {
      try {
        const pipelineRes = hasHallPairAudio
          ? await transcribeHallPcPairWithPipeline({
              rx1Buffer: options?.hallPairBuffers?.rx1,
              rx2Buffer: options?.hallPairBuffers?.rx2,
              rx1DurationHint: options?.hallPairBuffers?.rx1DurationHint,
              rx2DurationHint: options?.hallPairBuffers?.rx2DurationHint,
              callId: options?.callId,
              sttProviderOverride: activeProvider,
              onProgress: options?.onHallProgress,
              deps: {
                appendLog: (type, module, msg, details) => appendLog(type, module as any, msg, details),
              },
            })
          : await transcribeHallAudioWithPipeline({
              audioBuffer: Buffer.from(audioBase64!.data, 'base64'),
              callId: options?.callId,
              hallSource: options?.hallSource,
              sttProviderOverride: activeProvider,
              durationSecondsHint: callDurationSeconds,
              deps: {
                appendLog: (type, module, msg, details) => appendLog(type, module as any, msg, details),
              },
            });
        attemptedSttProvider = pipelineRes.attemptedProvider;
        sttHttpStatus = pipelineRes.lastErrorStatus;
        sttFailReason = pipelineRes.lastAsrFailReason;
        sttFailedModel = pipelineRes.lastFailedModel;
        sttRequestId = pipelineRes.lastRequestId;
        sttEndpointPath = pipelineRes.lastEndpointPath;
        sttCatalogVerdict = pipelineRes.lastCatalogVerdict;
        sttCatalogSummary = pipelineRes.lastCatalogSummary;

        if (pipelineRes.succeededSegmentsCount > 0 && pipelineRes.transcript.trim()) {
          const recoveredFromOutage = markAsrServiceRecovered('transcription_success');
          if (recoveredFromOutage) {
            setTimeout(() => {
              void processPendingAsrQueue({ forceImmediateServiceUnavailable: true });
            }, 500);
          }
          cleanTranscript = pipelineRes.transcript.trim();
          usedTranscriptionEngine = pipelineRes.engine;
          const isMissingPair = Boolean(options?.missingPairTrack || pipelineRes.missingPairTrack);
          hallPipelineMeta = {
            role_source: pipelineRes.roleSource,
            segment_count: pipelineRes.segmentCount,
            transcript_incomplete: pipelineRes.transcriptIncomplete,
            failed_segments:
              pipelineRes.failedSegments.length > 0 ? pipelineRes.failedSegments : undefined,
            stt_billed_seconds: pipelineRes.sttBilledSeconds,
            stt_channels_count: pipelineRes.sttChannelsCount,
            ...(pipelineRes.syncMethod
              ? {
                  hall_pair_sync_offset_sec: pipelineRes.syncOffsetSec ?? 0,
                  hall_pair_sync_method: pipelineRes.syncMethod,
                }
              : {}),
            ...(isMissingPair
              ? {
                  hall_missing_pair_track: true,
                  hall_missing_pair_note: HALL_MISSING_PAIR_NOTE,
                }
              : {}),
            ...(pipelineRes.coverage ? { hall_coverage: pipelineRes.coverage } : {}),
          };
          appendLog(
            pipelineRes.transcriptIncomplete ? 'warning' : 'success',
            'hall',
            `[Hall Pipeline] Стенограмма зала сформирована (${getSttProviderLabel(attemptedSttProvider)}, role_source=${pipelineRes.roleSource}, сегментов=${pipelineRes.segmentCount}, сбоев=${pipelineRes.failedSegments.length}, STT=${pipelineRes.sttBilledHours.toFixed(2)}ч).`
          );
        } else if (pipelineRes.noSpeechDetected) {
          hallPipelineNoSpeech = true;
          const isMissingPair = Boolean(options?.missingPairTrack || pipelineRes.missingPairTrack);
          hallPipelineMeta = {
            role_source: pipelineRes.roleSource,
            segment_count: pipelineRes.segmentCount,
            transcript_incomplete: false,
            failed_segments: undefined,
            stt_billed_seconds: pipelineRes.sttBilledSeconds,
            stt_channels_count: pipelineRes.sttChannelsCount,
            ...(pipelineRes.syncMethod
              ? {
                  hall_pair_sync_offset_sec: pipelineRes.syncOffsetSec ?? 0,
                  hall_pair_sync_method: pipelineRes.syncMethod,
                }
              : {}),
            ...(isMissingPair
              ? {
                  hall_missing_pair_track: true,
                  hall_missing_pair_note: HALL_MISSING_PAIR_NOTE,
                }
              : {}),
          };
          sttErrorReason = pipelineRes.lastError || HALL_NO_SPEECH_TRANSCRIPT;
          usedTranscriptionEngine = pipelineRes.engine !== 'none' ? pipelineRes.engine : undefined;
          appendLog(
            'info',
            'hall',
            `[Hall Pipeline] Разборчивая речь не обнаружена (${getSttProviderLabel(attemptedSttProvider)}). Статус no_speech — оценка качества не проводится.`
          );
        } else {
          hallPipelineMeta = undefined;
          sttErrorReason =
            pipelineRes.lastError ||
            'Не удалось расшифровать ни один сегмент зальной записи (или в записи отсутствует речь).';
          usedTranscriptionEngine = 'none';
          appendLog('warning', 'hall', `[Hall Pipeline] ${sttErrorReason}`);
        }
      } catch (hallErr: any) {
        hallPipelineMeta = undefined;
        sttErrorReason = hallErr?.message || String(hallErr);
        usedTranscriptionEngine = 'none';
        appendLog('error', 'hall', `[Hall Pipeline] Ошибка конвейера зальной записи: ${sttErrorReason}`);
      }
    } else {
      try {
        const audioBuffer = Buffer.from(audioBase64!.data, 'base64');
        const mime = audioBase64!.mimeType || 'audio/mp3';
        const sttResult = await transcribeAudio(
          audioBuffer,
          mime,
          (type, msg) => appendLog(type, 'speechkit', msg),
          activeProvider,
          undefined,
          {
            callId: options?.callId,
            isPreparedWav: options?.isPreparedWav,
            emitIncidentSummary: false,
          }
        );
        if (sttResult.attemptedProvider) {
          attemptedSttProvider = sttResult.attemptedProvider;
        }
        sttAttempts = sttResult.attempts ?? 1;
        preparedWavBuffer = sttResult.preparedWav;
        sttHttpStatus = sttResult.httpStatus;
        sttFailReason = sttResult.asrFailReason;
        sttFailedModel = sttResult.failedModel;
        sttFallbackModelsTried = sttResult.fallbackModelsTried;
        sttRequestId = sttResult.requestId;
        sttEndpointPath = sttResult.endpointPath;
        sttCatalogVerdict = sttResult.catalogVerdict;
        sttCatalogSummary = sttResult.catalogSummary;
        if (sttResult.text && sttResult.text.trim()) {
          const recoveredFromOutage = markAsrServiceRecovered('transcription_success');
          if (recoveredFromOutage) {
            setTimeout(() => {
              void processPendingAsrQueue({ forceImmediateServiceUnavailable: true });
            }, 500);
          }
          cleanTranscript = fixDuplicatedTranscript(sttResult.text.trim());
          usedTranscriptionEngine = sttResult.engine;
          appendLog('success', 'speechkit', `Аудиозапись успешно расшифрована (${getSttProviderLabel(attemptedSttProvider)}, ${cleanTranscript.length} симв.)`);
          if (attemptedSttProvider === 'gigaam_v3') {
            const summaryLine = formatGigaAsrIncidentSummary(options?.callId, 'completed', { attempts: sttAttempts });
            console.log(summaryLine);
            appendLog('success', 'speechkit', summaryLine);
          }
        } else {
          sttErrorReason = sttResult.error || 'Распознавание речи вернуло пустой текст (в записи отсутствует разборчивая речь или тишина)';
          usedTranscriptionEngine = sttResult.engine;
          appendLog('warning', 'speechkit', sttErrorReason);
        }
      } catch (sttErr: any) {
        sttErrorReason = sttErr.message || String(sttErr);
        usedTranscriptionEngine = 'none';
        sttHttpStatus = typeof sttErr?.status === 'number' ? sttErr.status : undefined;
        sttFailReason = classifyAsrFailReason(sttErr, sttHttpStatus, sttErr?.http404Body);
        sttFailedModel = typeof sttErr?.asrModel === 'string' ? sttErr.asrModel : undefined;
        sttFallbackModelsTried = Array.isArray(sttErr?.asrFallbackModelsTried) ? sttErr.asrFallbackModelsTried : undefined;
        sttRequestId = typeof sttErr?.asrRequestId === 'string' ? sttErr.asrRequestId : undefined;
        sttEndpointPath = typeof sttErr?.asrEndpointPath === 'string' ? sttErr.asrEndpointPath : undefined;
        sttCatalogVerdict = typeof sttErr?.asrCatalogVerdict === 'string' ? sttErr.asrCatalogVerdict : undefined;
        sttCatalogSummary = typeof sttErr?.asrCatalogSummary === 'string' ? sttErr.asrCatalogSummary : undefined;
        appendLog('error', 'speechkit', `Ошибка распознавания речи (${activeProviderLabel}): ${sttErrorReason}`);
      }
    }
  }

  // Для зальных записей в канальной (role_source: 'channels') и аппаратной (role_source: 'device') схемах
  // диаризация и восстановление ролей не применяются — роли фиксированы по построению.
  if (
    cleanTranscript &&
    options?.source !== 'hall' &&
    options?.roleSource !== 'channels' &&
    options?.roleSource !== 'device' &&
    hallPipelineMeta?.role_source !== 'channels' &&
    hallPipelineMeta?.role_source !== 'device'
  ) {
    cleanTranscript = refineTranscriptRoles(fixDuplicatedTranscript(cleanTranscript));
  }

  // Strict check for calls WITHOUT speech:
  if (!cleanTranscript) {
    if (hasAudio) {
      const originalAudioBuf = audioBase64?.data
        ? Buffer.from(audioBase64.data, 'base64')
        : options?.hallPairBuffers?.rx1 || options?.hallPairBuffers?.rx2 || Buffer.alloc(0);
      const audioKbytes = Math.round(originalAudioBuf.length / 1024);
      const durStr = callDurationSeconds !== undefined ? `, ${callDurationSeconds} сек.` : '';
      // ВАЖНО: используем именно того провайдера, который фактически запускался,
      // а не повторный вызов resolveActiveSttProvider() (глобальная настройка могла поменяться пока шёл запрос).
      const activeProviderLabel = getSttProviderLabel(attemptedSttProvider);
      const isNoSpeechVerdict = Boolean(
        hallPipelineNoSpeech ||
        isAsrNoSpeechMessage(sttErrorReason) ||
        sttFailReason === 'empty_audio'
      );
      const isHardSttFailure = Boolean(
        sttErrorReason &&
        !isNoSpeechVerdict
      );

      // Для зальных записей без разборчивой речи (тишина / фоновая музыка) не вызываем GigaChat,
      // не выставляем оценку и присваиваем статус no_speech (если администратор не запросил принудительный пересчёт).
      if (options?.source === 'hall' && !isHardSttFailure) {
        if (options?.forceAnalyzeNoSpeech) {
          appendLog(
            'info',
            'hall',
            `[Hall Pipeline] Принудительный пересчёт администратором для записи без речи (${options?.callId || 'hall'}).`
          );
          cleanTranscript =
            '[Принудительный анализ администратором: ASR не обнаружил разборчивой речи в аудиозаписи (тишина или фоновый звук).]';
        } else {
          appendLog(
            'info',
            'hall',
            `[Hall Pipeline] Запись ${options?.callId || 'hall'} не содержит разборчивой речи — присвоен статус no_speech, вызов GigaChat пропущен.`
          );
          return buildHallNoSpeechCallUpdate({
            transcript: sttErrorReason || HALL_NO_SPEECH_TRANSCRIPT,
            engine: usedTranscriptionEngine,
            hallPipelineMeta,
          });
        }
      }

      if (isHardSttFailure) {
        const resolvedFailReason =
          sttFailReason || classifyAsrFailReason({ message: sttErrorReason, status: sttHttpStatus }, sttHttpStatus);
        const isServiceUnavailable404 =
          resolvedFailReason === 'service_unavailable' ||
          resolvedFailReason === 'model_not_found' ||
          sttHttpStatus === 404;
        const failedModelName = sttFailedModel || (attemptedSttProvider === 'gigaam_v3' ? getGigaAmConfig().variant : undefined);

        // При HTTP 404 от транскрибации:
        // Классифицируем как service_unavailable (внутренняя ошибка провайдера, не ошибка звонка).
        // Статус — не финальный «Требует расшифровки», а «Ожидает расшифровки (сервис ASR недоступен)».
        // Повтор с плавающим интервалом 30 мин → 1 ч → 3 ч (сброс до 15 мин после первого успеха).
        // Алерт в VK-чат при первых двух 404 подряд с последним x-request-id.
        // В карточке звонка клиенту (админу салона) показываем только понятный текст без технических деталей.
        if (isServiceUnavailable404) {
          consecutiveAsr404Failures += 1;
          asrHad404Outage = true;
          if (sttRequestId) {
            lastAsr404RequestId = sttRequestId;
          }
          const currentDeferredAttempt = options?.deferredAttempt ?? 0;
          const nextAttempt = currentDeferredAttempt + 1;
          const bufferToArchive = preparedWavBuffer && preparedWavBuffer.length > 44 ? preparedWavBuffer : originalAudioBuf;
          const wavReady = Boolean((preparedWavBuffer && preparedWavBuffer.length > 44) || options?.isPreparedWav);
          const effectiveCallId = options?.callId || `call-${Date.now()}`;
          const savedMeta = await savePendingTranscriptionAudio(effectiveCallId, bufferToArchive, {
            isWav: wavReady,
            mimeType: audioBase64!.mimeType,
          });
          const modelLabel = failedModelName || getGigaAmConfig().variant;
          const endpointPath = sttEndpointPath || '/v1/audio/transcriptions';
          const retry404DelayMs = computeAsr404RetryDelayMs(nextAttempt, {
            afterRecoveryReset: asrPostRecoveryResetActive,
          });
          const retry404DelayMin = Math.round(retry404DelayMs / 60000);
          const retryAfterIso = new Date(Date.now() + retry404DelayMs).toISOString();

          let alertSentAt: string | undefined;
          if (consecutiveAsr404Failures >= ASR_404_ALERT_CONSECUTIVE_THRESHOLD) {
            const alertRes = await notifyAdminAsr404Threshold({
              endpointPath,
              requestId: sttRequestId || lastAsr404RequestId,
              modelName: modelLabel,
              fallbackModels: sttFallbackModelsTried,
              consecutiveFailures: consecutiveAsr404Failures,
              catalogVerdict: sttCatalogVerdict,
              catalogSummary: sttCatalogSummary,
              callId: effectiveCallId,
            });
            alertSentAt = alertRes.sentAt;
          }

          const diagNote = sttCatalogSummary ? `; /v1/models: ${sttCatalogSummary}` : '';
          const reqIdNote = sttRequestId ? `; x-request-id=${sttRequestId}` : '';
          const scheduleLabel = asrPostRecoveryResetActive ? '15→30→60→180 мин' : '30→60→180 мин';
          const scheduleNote = `повтор через ${retry404DelayMin} мин (${scheduleLabel})`;
          const failSummary = formatGigaAsrIncidentSummary(effectiveCallId, 'deferred', {
            reason: `service_unavailable (${modelLabel}, подряд 404: ${consecutiveAsr404Failures}${reqIdNote}${diagNote}); ${scheduleNote}, аудио сохранено (${savedMeta.storage.toUpperCase()})`,
          });
          console.warn(failSummary);
          appendLog('warning', 'speechkit', failSummary);

          return {
            status: 'needs_transcription',
            transcription_status: ASR_SERVICE_UNAVAILABLE_STATUS_LABEL,
            asr_fail_reason: 'service_unavailable',
            asr_failed_model: modelLabel,
            asr_last_request_id: sttRequestId || lastAsr404RequestId,
            asr_endpoint_path: endpointPath,
            asr_catalog_verdict: sttCatalogVerdict,
            asr_catalog_summary: sttCatalogSummary,
            asr_404_consecutive_failures: consecutiveAsr404Failures,
            pending_asr_alert_sent_at: alertSentAt,
            pending_asr_s3_key: savedMeta.s3Key,
            pending_asr_local_path: savedMeta.localPath,
            pending_asr_wav_ready: savedMeta.isWav,
            pending_asr_mime_type: savedMeta.mimeType,
            pending_asr_retry_after: retryAfterIso,
            pending_asr_attempts: nextAttempt,
            pending_asr_last_error: sttErrorReason,
            transcript: ASR_CLIENT_FRIENDLY_WAITING_TEXT,
            summary: ASR_CLIENT_FRIENDLY_WAITING_TEXT,
            key_facts: {
              is_dispute: false,
              dispute_reason: null,
              promises: [],
              tone_client: 'нейтральный',
              tone_manager: 'нейтральный',
              call_outcome: ASR_SERVICE_UNAVAILABLE_STATUS_LABEL,
              booking_status: 'не применимо',
              client_issue: ASR_CLIENT_FRIENDLY_WAITING_TEXT,
            },
            trigger_phrases: [],
            recommendations: [ASR_CLIENT_FRIENDLY_WAITING_TEXT],
            operator_score: null,
            operator_comment: ASR_CLIENT_FRIENDLY_WAITING_TEXT,
            error_message: undefined,
            fallback_reason: undefined,
            transcription_engine: 'none',
          };
        }

        const isConfigOrAuthError =
          sttHttpStatus === 401 ||
          sttHttpStatus === 403 ||
          /не настроен|укажите api[- ]?ключ|ошибка авторизации|unauthorized|forbidden/i.test(sttErrorReason);
        const currentDeferredAttempt = options?.deferredAttempt ?? 0;
        const shouldDeferRetry = !isConfigOrAuthError && currentDeferredAttempt < PENDING_ASR_MAX_DEFERRED_ATTEMPTS;

        if (shouldDeferRetry) {
          const bufferToArchive = preparedWavBuffer && preparedWavBuffer.length > 44 ? preparedWavBuffer : originalAudioBuf;
          const wavReady = Boolean((preparedWavBuffer && preparedWavBuffer.length > 44) || options?.isPreparedWav);
          const effectiveCallId = options?.callId || `call-${Date.now()}`;
          const savedMeta = await savePendingTranscriptionAudio(effectiveCallId, bufferToArchive, {
            isWav: wavReady,
            mimeType: audioBase64!.mimeType,
          });
          const retryDelayMin = Math.round(PENDING_ASR_RETRY_DELAY_MS / 60000);
          const retryAfterIso = new Date(Date.now() + PENDING_ASR_RETRY_DELAY_MS).toISOString();
          const deferSummary = formatGigaAsrIncidentSummary(effectiveCallId, 'deferred', {
            reason: `${sttErrorReason}; причина=${resolvedFailReason}; повтор через ${retryDelayMin} мин, ${wavReady ? 'WAV готов' : 'исходное аудио'} (${savedMeta.storage.toUpperCase()})`,
          });
          console.warn(deferSummary);
          appendLog('warning', 'speechkit', deferSummary);

          return {
            status: 'needs_transcription',
            transcription_status: 'Требует расшифровки',
            asr_fail_reason: resolvedFailReason,
            asr_failed_model: failedModelName,
            pending_asr_s3_key: savedMeta.s3Key,
            pending_asr_local_path: savedMeta.localPath,
            pending_asr_wav_ready: savedMeta.isWav,
            pending_asr_mime_type: savedMeta.mimeType,
            pending_asr_retry_after: retryAfterIso,
            pending_asr_attempts: currentDeferredAttempt + 1,
            pending_asr_last_error: sttErrorReason,
            transcript: `Требует расшифровки. Аудиозапись сохранена (${savedMeta.storage.toUpperCase()}, ${wavReady ? 'WAV 16кГц готов' : `${audioKbytes} КБ`}), запланирован автоматический повтор через ${retryDelayMin} мин.`,
            summary: `Требует расшифровки: ${activeProviderLabel} временно недоступен (${sttErrorReason}). Аудиозапись сохранена без потерь, автоматический повтор расшифровки через ${retryDelayMin} мин.`,
            key_facts: {
              is_dispute: false,
              dispute_reason: null,
              promises: [],
              tone_client: 'нейтральный',
              tone_manager: 'нейтральный',
              call_outcome: 'Требует расшифровки',
              booking_status: 'не применимо',
              client_issue: `Требует расшифровки (${activeProviderLabel}): ${sttErrorReason}`,
            },
            trigger_phrases: [],
            recommendations: [
              `Звонок поставлен в очередь автоматического повтора расшифровки через ${retryDelayMin} мин.`,
              'При необходимости вы можете прослушать запись в плеере или запустить пересчёт вручную.',
            ],
            operator_score: null,
            operator_comment: `Требует расшифровки (${activeProviderLabel}): ${sttErrorReason}`,
            error_message: `Требует расшифровки (${activeProviderLabel}): ${sttErrorReason}`,
            transcription_engine: 'none',
          };
        }

        const failSummary = formatGigaAsrIncidentSummary(options?.callId, 'failed', {
          reason: sttErrorReason,
        });
        console.error(failSummary);
        appendLog('error', 'speechkit', failSummary);
        return {
          asr_fail_reason: resolvedFailReason,
          asr_failed_model: failedModelName,
          transcript: `Ошибка распознавания речи (${activeProviderLabel}): ${sttErrorReason}`,
          summary: `Аудиозапись доступна (${audioKbytes} КБ${durStr}), но транскрибация через ${activeProviderLabel} завершилась ошибкой: ${sttErrorReason}`,
          key_facts: {
            is_dispute: false,
            dispute_reason: null,
            promises: [],
            tone_client: 'нейтральный',
            tone_manager: 'нейтральный',
            call_outcome: 'ошибка распознавания',
            booking_status: 'не применимо',
            client_issue: `Ошибка STT (${activeProviderLabel}): ${sttErrorReason}`
          },
          trigger_phrases: [],
          recommendations: [
            `Проверьте настройки и API-ключ для ${activeProviderLabel} в панели администратора.`,
            'Прослушайте запись в плеере и запустите перетранскрибацию повторно.'
          ],
          operator_score: null,
          operator_comment: `Ошибка распознавания речи (${activeProviderLabel}): ${sttErrorReason}`,
          error_message: `Ошибка распознавания речи (${activeProviderLabel}): ${sttErrorReason}`,
          transcription_engine: 'none',
        };
      }

      appendLog('info', 'megafon', `Аудиозапись получена (${audioKbytes} КБ${durStr}). Ожидание расшифровки речи...`);

      return {
        transcript: `Стенограмма ожидает расшифровки. Аудиозапись доступна в плеере (${audioKbytes} КБ${durStr}).`,
        summary: `Аудиозапись звонка доступна для прослушивания в плеере (${audioKbytes} КБ${durStr}), автоматическая расшифровка ожидает обработки. Вы можете прослушать запись в плеере.`,
        key_facts: {
          is_dispute: false,
          dispute_reason: null,
          promises: [],
          tone_client: 'нейтральный',
          tone_manager: 'нейтральный',
          call_outcome: 'ожидает расшифровки',
          booking_status: 'не применимо',
          client_issue: sttErrorReason || 'Аудиозапись загружена и воспроизводится в плеере, расшифровка речи ожидает обработки'
        },
        trigger_phrases: [],
        recommendations: [
          'Прослушайте аудиозапись разговора в плеере ниже.',
          'Для расшифровки нажмите кнопку «Пересчитать» или проверьте настройки распознавания речи.'
        ],
        operator_score: null,
        operator_comment: options?.missingPairTrack
          ? `Второй трек не получен — оценка не выставляется (класс: H-A/пустой). ${sttErrorReason || 'Разборчивая речь отсутствует.'}`
          : sttErrorReason
          ? `Распознавание (${activeProviderLabel}): ${sttErrorReason}`
          : `Запись разговора доступна для прослушивания в плеере (${audioKbytes} КБ${durStr}). Оценка работы оператора ожидает распознавания речи.`,
        ...(options?.missingPairTrack
          ? {
              hall_missing_pair_track: true,
              hall_missing_pair_note: HALL_MISSING_PAIR_NOTE,
              hall_record_class: 'H-A/пустой' as const,
            }
          : {}),
        ...(usedTranscriptionEngine ? { transcription_engine: usedTranscriptionEngine } : {}),
      };
    }

    if (!cleanTranscript) {
      appendLog('warning', 'gigachat', 'Отсутствует аудиозапись или текст диалога для анализа. Вызов ИИ пропущен.');
      return {
        transcript: 'Запись разговора и стенограмма отсутствуют',
        summary: 'Звонок не состоялся или аудиозапись не была сохранена на сервере АТС.',
        key_facts: {
          is_dispute: false,
          dispute_reason: null,
          promises: [],
          tone_client: 'нейтральный',
          tone_manager: 'нейтральный',
          call_outcome: 'не состоялся',
          booking_status: 'не применимо',
          client_issue: 'Отсутствует аудиозапись или текст для анализа'
        },
        trigger_phrases: [],
        recommendations: ['Обеспечить наличие аудиозаписи или текста диалога для проведения анализа.'],
        operator_score: null,
        operator_comment: 'Оценка не выставлена: аудиозапись отсутствует.'
      };
    }
  }

  // Дополнительная защита для зальных записей: если ASR вернул только вердикт об отсутствии речи,
  // теги шума/музыки или пустой диалог — не отправляем в GigaChat (кроме принудительного пересчёта админом).
  if (
    options?.source === 'hall' &&
    !options?.forceAnalyzeNoSpeech &&
    isHallTranscriptNoSpeech(cleanTranscript, sttErrorReason, sttFailReason)
  ) {
    appendLog(
      'info',
      'hall',
      `[Hall Pipeline] Стенограмма зальной записи ${options?.callId || 'hall'} не содержит разборчивой речи — присвоен статус no_speech, вызов GigaChat пропущен.`
    );
    return buildHallNoSpeechCallUpdate({
      transcript: sttErrorReason || cleanTranscript || HALL_NO_SPEECH_TRANSCRIPT,
      engine: usedTranscriptionEngine,
      hallPipelineMeta,
    });
  }

  // 2. Anonymize transcript per 152-ФЗ before sending to LLM
  const anonymizedText = anonymizeTranscript(cleanTranscript);

  // 2b. Вычисляем покрытие аудио (battery coverage) для зальных записей — исключительно метаданные,
  // никогда не меняет класс H-A…H-D и не обнуляет operator_score.
  const hallCoverage: HallAudioCoverageReport | undefined =
    options?.source === 'hall'
      ? hallPipelineMeta?.hall_coverage ||
        computeHallAudioCoverage({
          transcript: cleanTranscript,
          durationSeconds: callDurationSeconds || 0,
          roleSource: hallPipelineMeta?.role_source || options?.roleSource,
          gapThresholdMinutes: getHallRuntimeLimits().coverageGapMinutes,
        })
      : undefined;
  const hallCoverageFields: Partial<CallRecord> = hallCoverage
    ? {
        hall_coverage: hallCoverage,
        hall_coverage_pct: hallCoverage.coveragePct,
        hall_coverage_incomplete: hallCoverage.incompleteShiftCoverage,
        hall_coverage_incomplete_label: hallCoverage.incompleteShiftCoverage
          ? hallCoverage.incompleteLabel
          : undefined,
        hall_coverage_pauses_count: hallCoverage.perChannelMonitored
          ? Math.max(
              hallCoverage.pauses.length,
              (hallCoverage.channels?.manager.pauses.length || 0) +
                (hallCoverage.channels?.guest.pauses.length || 0)
            )
          : hallCoverage.pauses.length,
      }
    : {};
  const hallContext =
    options?.source === 'hall'
      ? {
          isHall: true,
          coverage: hallCoverage,
          managerName: options?.managerName,
          roleSource: hallPipelineMeta?.role_source || options?.roleSource,
          forceAnalyzeNoSpeech: Boolean(options?.forceAnalyzeNoSpeech),
        }
      : undefined;

  // 3. Select GigaChat model
  const db = readDb();
  let modelToUse: GigaChatModel = (requestedModel as GigaChatModel) || db.config.default_gigachat_model || 'GigaChat:Ultra';
  if (!modelToUse.startsWith('GigaChat')) {
    modelToUse = 'GigaChat:Ultra';
  }

  const currentSalon = getEffectiveSalonName(db.config);
  appendLog('info', 'gigachat', `Отправка обезличенной стенограммы на анализ в ${modelToUse} (салон «${currentSalon}», длительность: ${callDurationSeconds ?? 'н/д'} сек)...`);
  try {
    const customPrompt = db.config?.customSystemPrompt || db.config?.credentials?.customSystemPrompt;
    const analysis = await analyzeWithRetry(
      anonymizedText,
      modelToUse,
      (type, msg) => appendLog(type, 'gigachat', msg),
      callDurationSeconds,
      currentSalon,
      customPrompt,
      callTimestamp,
      { throwOnUnavailable: Boolean(options?.isManual), hallContext }
    );
    const feedbackSourceLabel =
      (analysis.feedback_source || 'model') === 'model'
        ? '[Feedback source: model]'
        : `[Feedback source: ${analysis.feedback_source} (причина: ${analysis.feedback_reason || analysis.fallback_reason || 'не указана'})]`;
    if (analysis.summary_source === 'template' && analysis.fallback_reason) {
      appendLog('warning', 'gigachat', `[GigaChat FALLBACK] Анализ выполнен локальным резервом. Причина: ${analysis.fallback_reason}. ${feedbackSourceLabel}`);
    } else {
      appendLog('success', 'gigachat', `Анализ звонка успешно выполнен моделью ${modelToUse}. [Summary source: ${analysis.summary_source || 'model'}] [Mistakes source: ${analysis.mistakes_source || 'model'}] ${feedbackSourceLabel}`);
    }
    const isMissingPairSingleTrack = Boolean(
      options?.missingPairTrack || hallPipelineMeta?.hall_missing_pair_track
    );
    const missingPairClass: 'H-B/фрагмент' | 'H-A/пустой' =
      cleanTranscript.trim().length > 20 ? 'H-B/фрагмент' : 'H-A/пустой';
    const missingPairPrefix = `Второй трек не получен — оценка не выставляется (класс: ${missingPairClass}). `;

    return {
      transcript: options?.source === 'hall' ? cleanTranscript : (analysis.formatted_transcript || cleanTranscript),
      summary: analysis.transcript_summary,
      booking_status: analysis.booking_status || analysis.key_facts?.booking_status,
      structured_summary: analysis.structured_summary,
      evaluation: analysis.evaluation,
      criteria_scores: analysis.criteria_scores,
      key_facts: {
        ...analysis.key_facts,
        booking_status: analysis.booking_status || analysis.key_facts?.booking_status,
        structured_summary: analysis.structured_summary,
        evaluation: analysis.evaluation,
        criteria_scores: analysis.criteria_scores,
        promises: analysis.key_facts?.promises || []
      },
      trigger_phrases: [],
      recommendations: Array.isArray(analysis.recommendations) ? analysis.recommendations : (analysis.recommendations ? [analysis.recommendations] : []),
      operator_score: isMissingPairSingleTrack ? null : analysis.operator_score,
      operator_mistakes: analysis.operator_mistakes || [],
      operator_comment: isMissingPairSingleTrack
        ? `${missingPairPrefix}${analysis.operator_comment || ''}`.trim()
        : analysis.operator_comment,
      missed_opportunities: analysis.missed_opportunities,
      verification_report: analysis.verification_report,
      verification_flags: analysis.verification_flags,
      summary_source: analysis.summary_source || 'model',
      mistakes_source: analysis.mistakes_source || 'model',
      feedback_source: analysis.feedback_source || 'model',
      feedback_reason: analysis.feedback_reason,
      fallback_reason: analysis.summary_source === 'model' ? undefined : analysis.fallback_reason,
      model_used: modelToUse,
      ...(usedTranscriptionEngine ? { transcription_engine: usedTranscriptionEngine } : {}),
      ...(hallPipelineMeta || {}),
      ...hallCoverageFields,
      ...(analysis.hall_class ? { hall_class: analysis.hall_class } : {}),
      ...(analysis.role_confidence ? { role_confidence: analysis.role_confidence } : {}),
      ...(analysis.hall_status_label ? { hall_status_label: analysis.hall_status_label } : {}),
      ...(analysis.hall_consultation ? { hall_consultation: analysis.hall_consultation } : {}),
      ...(analysis.hall_class && !isMissingPairSingleTrack ? { hall_record_class: analysis.hall_class } : {}),
      ...(isMissingPairSingleTrack
        ? {
            hall_missing_pair_track: true,
            hall_missing_pair_note: HALL_MISSING_PAIR_NOTE,
            hall_record_class: missingPairClass,
          }
        : {}),
    };
  } catch (llmErr: any) {
    const fallbackReason: string =
      llmErr?.fallbackReason ||
      (llmErr?.isGigaChatUnavailable
        ? 'GigaChat не настроен (ключ отсутствует)'
        : llmErr?.isJsonFormatError
        ? `ошибка формата после 4 попыток: ${llmErr?.jsonErrorMessage || llmErr?.message || String(llmErr)}`
        : `ошибка после 4 попыток: ${llmErr?.message || String(llmErr)}`);
    if (options?.isManual) {
      appendLog(
        'error',
        'gigachat',
        `[GigaChat REANALYZE-ERR] Ручной пересчёт прерван (${fallbackReason}). Предыдущий результат сохранён.`
      );
      const propagated: any = new Error(fallbackReason);
      propagated.fallbackReason = fallbackReason;
      propagated.isGigaChatUnavailable = Boolean(llmErr?.isGigaChatUnavailable);
      propagated.isJsonFormatError = Boolean(llmErr?.isJsonFormatError);
      propagated.statusCode = 503;
      throw propagated;
    }
    appendLog('error', 'gigachat', `[GigaChat FALLBACK] Анализ выполнен локальным резервом. Причина: ${fallbackReason}`);
    const fallbackRes =
      options?.source === 'hall'
        ? generateLocalHallFallbackAnalysis(
            cleanTranscript,
            modelToUse,
            callDurationSeconds,
            currentSalon,
            fallbackReason,
            callTimestamp,
            getPersistedYclientsMasterNames(),
            hallContext
          )
        : generateLocalFallbackAnalysis(
            cleanTranscript,
            modelToUse,
            callDurationSeconds,
            currentSalon,
            fallbackReason,
            callTimestamp,
            getPersistedYclientsMasterNames(),
            hallContext
          );
    const isMissingPairSingleTrack = Boolean(
      options?.missingPairTrack || hallPipelineMeta?.hall_missing_pair_track
    );
    const missingPairClass: 'H-B/фрагмент' | 'H-A/пустой' =
      cleanTranscript.trim().length > 20 ? 'H-B/фрагмент' : 'H-A/пустой';
    const missingPairPrefix = `Второй трек не получен — оценка не выставляется (класс: ${missingPairClass}). `;

    return {
      transcript: options?.source === 'hall' ? cleanTranscript : (fallbackRes.formatted_transcript || cleanTranscript),
      summary: fallbackRes.transcript_summary,
      booking_status: fallbackRes.booking_status,
      structured_summary: fallbackRes.structured_summary,
      evaluation: fallbackRes.evaluation,
      criteria_scores: fallbackRes.criteria_scores,
      key_facts: {
        ...fallbackRes.key_facts,
        booking_status: fallbackRes.booking_status,
        structured_summary: fallbackRes.structured_summary,
        evaluation: fallbackRes.evaluation,
        criteria_scores: fallbackRes.criteria_scores,
        promises: fallbackRes.key_facts?.promises || []
      },
      trigger_phrases: [],
      recommendations: Array.isArray(fallbackRes.recommendations)
        ? fallbackRes.recommendations
        : (fallbackRes.recommendations ? [fallbackRes.recommendations] : []),
      operator_score: isMissingPairSingleTrack ? null : fallbackRes.operator_score,
      operator_mistakes: fallbackRes.operator_mistakes || [],
      operator_comment: isMissingPairSingleTrack
        ? `${missingPairPrefix}${fallbackRes.operator_comment || ''}`.trim()
        : fallbackRes.operator_comment,
      verification_report: fallbackRes.verification_report,
      verification_flags: fallbackRes.verification_flags,
      summary_source: 'template',
      mistakes_source: 'template',
      feedback_source: 'template',
      fallback_reason: fallbackReason,
      model_used: modelToUse,
      ...(usedTranscriptionEngine ? { transcription_engine: usedTranscriptionEngine } : {}),
      ...(hallPipelineMeta || {}),
      ...hallCoverageFields,
      ...(fallbackRes.hall_class ? { hall_class: fallbackRes.hall_class } : {}),
      ...(fallbackRes.role_confidence ? { role_confidence: fallbackRes.role_confidence } : {}),
      ...(fallbackRes.hall_status_label ? { hall_status_label: fallbackRes.hall_status_label } : {}),
      ...(fallbackRes.hall_consultation ? { hall_consultation: fallbackRes.hall_consultation } : {}),
      ...(fallbackRes.hall_class && !isMissingPairSingleTrack ? { hall_record_class: fallbackRes.hall_class } : {}),
      ...(isMissingPairSingleTrack
        ? {
            hall_missing_pair_track: true,
            hall_missing_pair_note: HALL_MISSING_PAIR_NOTE,
            hall_record_class: missingPairClass,
          }
        : {}),
    };
  }
}

// Local simulation analysis with error-reporting support or premium dynamic transcript parsing
function getFallbackAnalysis(transcript: string, errorReason?: string, callDurationSeconds?: number, customSalonName?: string): Partial<CallRecord> {
  const currentSalon = customSalonName || getEffectiveSalonName();
  if (errorReason) {
    let readableError = 'Технический сбой аналитики.';
    if (errorReason === 'не удавалось скачать') {
      readableError = 'Ошибка: не удавалось скачать аудиофайл записи разговора с сервера АТС.';
    } else if (errorReason === 'отсутствует ключ GigaChat') {
      readableError = 'Ошибка: отсутствуют данные авторизации Сбер GigaChat (GIGACHAT_AUTH_KEY) в настройках системы.';
    } else if (errorReason === 'исчерпан лимит токенов') {
      readableError = 'Ошибка: превышена квота или лимит запросов к API GigaChat.';
    } else {
      readableError = errorReason;
    }

    return {
      transcript: readableError,
      summary: `Анализ звонка заблокирован из-за ошибки: ${readableError}`,
      key_facts: {
        is_dispute: false,
        dispute_reason: null,
        promises: [],
        tone_client: 'нейтральный',
        tone_manager: 'нейтральный',
        call_outcome: 'не успешно',
        client_issue: errorReason
      },
      trigger_phrases: [],
      recommendations: [
        'Для устранения неполадки проверьте правильность API-ключей в разделе "Интеграции & Модели".',
        'В случае проблем со скачиванием убедитесь, что медиасервер АТС Мегафон доступен из внешней сети.'
      ],
      operator_score: (errorReason === 'исчерпан лимит токенов' || errorReason?.includes('quota') || errorReason?.includes('limit')) ? null : 0,
      operator_comment: `Анализ работы оператора не состоялся по технической причине:\n- ${readableError}\nПожалуйста, устраните проблему и повторите попытку запроса звонков.`,
      summary_source: 'template',
      mistakes_source: 'template',
      feedback_source: 'template',
      fallback_reason: readableError
    };
  }

  const reason = 'вызов резервного генератора getFallbackAnalysis';
  const fallbackRes = generateLocalFallbackAnalysis(
    transcript,
    'GigaChat:Ultra',
    callDurationSeconds,
    currentSalon,
    reason,
    undefined,
    getPersistedYclientsMasterNames()
  );
  appendLog('info', 'gigachat', `[GigaChat FALLBACK] Анализ выполнен локальным резервом. Причина: ${fallbackRes.fallback_reason || reason}`);
  return {
    transcript: fallbackRes.formatted_transcript || transcript,
    summary: fallbackRes.transcript_summary,
    booking_status: fallbackRes.booking_status,
    structured_summary: fallbackRes.structured_summary,
    evaluation: fallbackRes.evaluation,
    criteria_scores: fallbackRes.criteria_scores,
    key_facts: {
      ...fallbackRes.key_facts,
      promises: []
    },
    trigger_phrases: [],
    recommendations: Array.isArray(fallbackRes.recommendations)
      ? fallbackRes.recommendations
      : [fallbackRes.recommendations],
    operator_score: fallbackRes.operator_score,
    operator_mistakes: fallbackRes.operator_mistakes || [],
    operator_comment: fallbackRes.operator_comment,
    summary_source: 'template',
    mistakes_source: 'template',
    feedback_source: 'template',
    fallback_reason: fallbackRes.fallback_reason || reason
  };
}

// Helper functions to format call timestamp in UTC+4 timezone
function formatUtc4DateTime(dateStr?: string): string {
  if (!dateStr) return '—';
  try {
    const date = new Date(dateStr);
    if (isNaN(date.getTime())) return dateStr;
    const utc4Date = new Date(date.getTime() + (4 * 3600 * 1000));
    const day = String(utc4Date.getUTCDate()).padStart(2, '0');
    const month = String(utc4Date.getUTCMonth() + 1).padStart(2, '0');
    const year = utc4Date.getUTCFullYear();
    const hours = String(utc4Date.getUTCHours()).padStart(2, '0');
    const minutes = String(utc4Date.getUTCMinutes()).padStart(2, '0');
    return `${day}.${month}.${year} ${hours}:${minutes} (UTC+4)`;
  } catch (e) {
    return dateStr;
  }
}

function formatUtc4Date(dateStr?: string): string {
  if (!dateStr) return '—';
  try {
    const date = new Date(dateStr);
    if (isNaN(date.getTime())) return dateStr;
    const utc4Date = new Date(date.getTime() + (4 * 3600 * 1000));
    const day = String(utc4Date.getUTCDate()).padStart(2, '0');
    const month = String(utc4Date.getUTCMonth() + 1).padStart(2, '0');
    const year = utc4Date.getUTCFullYear();
    return `${day}.${month}.${year}`;
  } catch (e) {
    return dateStr;
  }
}

function formatUtc4Time(dateStr?: string): string {
  if (!dateStr) return '—';
  try {
    const date = new Date(dateStr);
    if (isNaN(date.getTime())) return dateStr;
    const utc4Date = new Date(date.getTime() + (4 * 3600 * 1000));
    const hours = String(utc4Date.getUTCHours()).padStart(2, '0');
    const minutes = String(utc4Date.getUTCMinutes()).padStart(2, '0');
    return `${hours}:${minutes}`;
  } catch (e) {
    return dateStr;
  }
}

function formatCallDuration(seconds?: number): string {
  if (seconds === undefined || seconds === null || isNaN(seconds)) return 'н/д';
  if (seconds <= 0) return '00:00 (0 сек.)';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  if (mins === 0) {
    return `${secs} сек.`;
  }
  return `${mins} мин. ${secs} сек. (${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')})`;
}

function formatDurationMmSs(seconds?: number): string {
  if (seconds === undefined || seconds === null || isNaN(seconds)) return '00:00';
  const total = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

// Integration Sender - VK Chat Bot (REST API)
async function sendToVk(call: CallRecord, config: VkConfig, force: boolean = false): Promise<{ success: boolean; error?: string; skipped?: boolean }> {
  if (!config.enabled || !config.token) {
    appendLog('warning', 'vk', `Интеграция с VK: Отправка пропущена (интеграция отключена или токен отсутствует).`);
    return { success: false, error: 'Интеграция с VK отключена или отсутствует токен' };
  }

  // Do NOT send to VK if recording has no speech, failed, or transcript is missing / loading / error placeholder
  const statusStr = String(call.status);
  if (statusStr === 'no_speech') {
    appendLog('info', 'vk', `[Интеграция VK] Запись ${call.call_id} имеет статус no_speech (речь не обнаружена) — отправка в VK пропущена.`);
    return { success: false, skipped: true, error: 'Запись без разборчивой речи не отправляется в VK' };
  }
  const isTechnicalError = isTechnicalErrorResult(call) || isTechnicalFailedCall(call);
  const isFailedOrLoading = statusStr === 'failed' || 
                            statusStr === 'error' || 
                            isTechnicalError ||
                            !call.transcript || 
                            call.transcript === 'Загрузка аудиозаписи...' || 
                            call.transcript.includes('Аудиозапись не была загружена') ||
                            call.transcript.includes('Запись разговора и стенограмма отсутствуют') ||
                            call.transcript.includes('не удавалось скачать') ||
                            call.transcript.includes('не сформирована') ||
                            call.transcript.includes('не состоялся по технической причине');

  if (!force && isFailedOrLoading) {
    appendLog('info', 'vk', `[Интеграция VK] Отправка звонка ${call.call_id} отложена: произошла ошибка или анализ завершился сбоем. Выгрузка в ВК произойдет только после успешного повторного анализа.`);
    return { success: false, error: 'Анализ звонка завершился с технической ошибкой или ещё не готов' };
  }

  // Check if call was already sent to VK
  if (!force && call.sent_to_vk) {
    appendLog('info', 'vk', `Звонок ${call.call_id} уже ранее успешно опубликован в VK. Повторная загрузка пропущена для экономии токенов.`);
    return { success: true, skipped: true };
  }

  // Format message template (always guarantees mandatory «Краткий пересказ диалога» block)
  const message = formatVkCallMessage(call, config, {
    formatUtc4DateTime,
    formatUtc4Date,
    formatUtc4Time,
    formatCallDuration,
    formatDurationMmSs,
  });

  try {
    appendLog('info', 'vk', `Отправка результатов звонка ${call.call_id} в чат VK ${config.chatId}...`);
    
    // Perform a REAL integration fetch call as requested
    const response = await fetch('https://api.vk.com/method/messages.send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        access_token: config.token,
        peer_id: config.chatId,
        message: message,
        random_id: String(Math.floor(Math.random() * 1000000000)),
        v: '5.131'
      }),
      signal: AbortSignal.timeout(15000)
    });
    
    const result = await response.json();
    
    if (result.error) {
      let errorMsg = `Ошибка VK API Code ${result.error.error_code}: ${result.error.error_msg}`;
      if (result.error.error_code === 901) {
        errorMsg += `\n\n💡 РЕШЕНИЕ: Этот пользователь (peer_id: ${config.chatId}) должен написать первое сообщение вашей VK-группе (например, "Старт" или любое приветствие) или разрешить получение сообщений в настройках сообщества. Групповые чат-боты не могут отправлять сообщения пользователю первыми из-за ограничений безопасности ВКонтакте. Если вы отправляете в беседу (групповой чат), убедитесь, что бот добавлен в нее и имеет права администратора на отправку сообщений.`;
      }
      throw new Error(errorMsg);
    }

    // Mark as sent to VK in database
    const db = readDb();
    const callIdx = db.calls.findIndex((c: any) => c.call_id === call.call_id);
    if (callIdx !== -1) {
      db.calls[callIdx].sent_to_vk = true;
      db.calls[callIdx].vk_sent_at = new Date().toISOString();
      writeDb(db);
    }

    appendLog('success', 'vk', `Результаты звонка ${call.call_id} успешно отправлены в VK! Message ID: ${result.response || 'Ok'}`);
    return { success: true };
  } catch (error: any) {
    // If it was just using example credential placeholder, simulate beautifully
    if (config.token.includes('example')) {
      const db = readDb();
      const callIdx = db.calls.findIndex((c: any) => c.call_id === call.call_id);
      if (callIdx !== -1) {
        db.calls[callIdx].sent_to_vk = true;
        db.calls[callIdx].vk_sent_at = new Date().toISOString();
        writeDb(db);
      }
      appendLog('success', 'vk', `[Симуляция VK] Данные успешно сформированы и "отправлены" в чат VK.`, `Сообщение отправлено:\n${message}`);
      return { success: true };
    }
    
    appendLog('error', 'vk', `Ошибка отправки в VK: ${error.message || error}`);
    return { success: false, error: error.message || String(error) };
  }
}

// YClients работает СТРОГО в режиме «только чтение» списка мастеров (см. src/services/yclients.ts).
// Запись комментариев, задач или иных данных в YClients запрещена.

// SIMULATED EXTERNAL MEGAFON ATS SERVER
const getMockMegafonServerCalls = () => [
  {
    call_id: 'megafon-ext-101',
    timestamp: new Date(Date.now() - 3600000 * 0.2).toISOString(), // 12 mins ago
    duration_seconds: 135,
    type: 'incoming' as const,
    is_answered: true,
    client_phone: '+7 (911) 222-33-44',
    client_name: 'Виктория Козлова',
    operator_name: 'Анна (администратор)',
    transcript: 'Менеджер: Салон красоты Лик 28, здравствуйте! Меня зовут Анна.\nКлиент: Здравствуйте. Скажите, пожалуйста, у вас есть сегодня окошко на окрашивание в один тон у стилиста?\nМенеджер: Да, сегодня есть свободное время у мастера Натальи на 15:00 и на 18:00.\nКлиент: Давайте на 18:00, пожалуйста.\nМенеджер: Записала вас на 18:00. Как вас зовут?\nКлиент: Виктория.\nМенеджер: Очень приятно, Виктория. До встречи в 18:00!',
    status: 'запись готова'
  },
  {
    call_id: 'megafon-ext-102',
    timestamp: new Date(Date.now() - 3600000 * 0.5).toISOString(), // 30 mins ago
    duration_seconds: 0,
    type: 'incoming' as const,
    is_answered: false,
    client_phone: '+7 (905) 555-66-77',
    client_name: 'Дмитрий Иванов',
    operator_name: 'Мария (администратор)',
    transcript: '',
    status: 'пропущен'
  },
  {
    call_id: 'megafon-ext-103',
    timestamp: new Date(Date.now() - 3600000 * 1.5).toISOString(), // 1.5 hours ago
    duration_seconds: 110,
    type: 'outgoing' as const,
    is_answered: true,
    client_phone: '+7 (926) 333-55-11',
    client_name: 'Светлана Новикова',
    operator_name: 'Дмитрий (менеджер)',
    transcript: 'Менеджер: Алло, Светлана? Здравствуйте, это Дмитрий из салона Лик 28. Вы оставляли заявку на нашем сайте на чистку лица.\nКлиент: Да, здравствуйте, всё верно.\nМенеджер: Хотел предложить вам время завтра на 10:00 или послезавтра в 14:00. Что вам удобнее?\nКлиент: Завтра в 10:00 отлично подойдет.\nМенеджер: Прекрасно, записал вас на завтра в 10:00 к косметологу Ирине. Будем вас ждать!\nКлиент: Спасибо!',
    status: 'запись готова'
  },
  {
    call_id: 'megafon-ext-104',
    timestamp: new Date(Date.now() - 3600000 * 3).toISOString(), // 3 hours ago
    duration_seconds: 0,
    type: 'outgoing' as const,
    is_answered: false,
    client_phone: '+7 (912) 444-88-99',
    client_name: 'Игорь Петров',
    operator_name: 'Мария (администратор)',
    transcript: '',
    status: 'не отвечен'
  },
  {
    call_id: 'megafon-ext-105',
    timestamp: new Date(Date.now() - 3600000 * 6).toISOString(), // 6 hours ago
    duration_seconds: 155,
    type: 'incoming' as const,
    is_answered: true,
    client_phone: '+7 (915) 777-88-22',
    client_name: 'Марина Соколова',
    operator_name: 'Мария (администратор)',
    transcript: 'Менеджер: Алло, здравствуйте! Салон Лик 28, Мария.\nКлиент: Здравствуйте! Я бы хотела уточнить цену на лазерную эпиляцию голеней.\nМенеджер: Да, конечно. Лазерная эпиляция голеней у нас стоит 2500 рублей. Сейчас проходит акция: при первой процедуре мы делаем скидку 20%.\nКлиент: О, это супер! А на субботу есть время?\nМенеджер: Да, в субботу свободно 12:00, 14:30 и 17:00. К какому мастеру вас записать?\nКлиент: Давайте на 12:00, к любому свободному мастеру.\nМенеджер: Записала вас на субботу на 12:00. Будем ждать вас!',
    status: 'запись готова'
  },
  {
    call_id: 'megafon-ext-106',
    timestamp: new Date(Date.now() - 3600000 * 12).toISOString(), // 12 hours ago
    duration_seconds: 0,
    type: 'incoming' as const,
    is_answered: false,
    client_phone: '+7 (963) 123-45-67',
    client_name: 'Екатерина Кравченко',
    operator_name: 'Екатерина (администратор)',
    transcript: '',
    status: 'пропущен'
  },
  {
    call_id: 'megafon-ext-107',
    timestamp: new Date(Date.now() - 3600000 * 24).toISOString(), // 24 hours ago
    duration_seconds: 0,
    type: 'outgoing' as const,
    is_answered: false,
    client_phone: '+7 (999) 888-77-66',
    client_name: 'Михаил Юрьев',
    operator_name: 'Дмитрий (менеджер)',
    transcript: '',
    status: 'не отвечен'
  }
];

// Helper to format date into Megafon VATS YYYY-MM-DD HH:mm:ss format (Samara time UTC+4)
function formatDateForMegafon(date: Date): string {
  // Convert standard date to Samara time (UTC+4)
  const samaraTime = new Date(date.getTime() + 4 * 3600000);
  const pad = (num: number) => String(num).padStart(2, '0');
  const yyyy = samaraTime.getUTCFullYear();
  const MM = pad(samaraTime.getUTCMonth() + 1);
  const dd = pad(samaraTime.getUTCDate());
  const hh = pad(samaraTime.getUTCHours());
  const mm = pad(samaraTime.getUTCMinutes());
  const ss = pad(samaraTime.getUTCSeconds());
  return `${yyyy}-${MM}-${dd} ${hh}:${mm}:${ss}`;
}

// Helper to parse Megafon VATS date string into a timezone-aware ISO string (defaulting to Samara UTC+4)
function parseAtsDateToIso(dateStr: string): string {
  if (!dateStr) return new Date().toISOString();
  
  let s = dateStr.trim();
  
  // Separate date and time parts
  const parts = s.split(/\s+/);
  if (parts.length < 2) {
    const fallbackParsed = new Date(s);
    return !isNaN(fallbackParsed.getTime()) ? fallbackParsed.toISOString() : new Date().toISOString();
  }
  
  const datePart = parts[0]; // e.g. "19.07.2026" or "2026-07-19"
  const timePart = parts[1]; // e.g. "18:04:28"
  
  let year = '';
  let month = '';
  let day = '';
  
  if (datePart.includes('.')) {
    // DD.MM.YYYY
    const dParts = datePart.split('.');
    if (dParts.length === 3) {
      day = dParts[0].padStart(2, '0');
      month = dParts[1].padStart(2, '0');
      year = dParts[2];
    }
  } else if (datePart.includes('-')) {
    // YYYY-MM-DD
    const dParts = datePart.split('-');
    if (dParts.length === 3) {
      year = dParts[0];
      month = dParts[1].padStart(2, '0');
      day = dParts[2].padStart(2, '0');
    }
  }
  
  if (year && month && day) {
    const isoWithOffset = `${year}-${month}-${day}T${timePart}+04:00`;
    const testDate = new Date(isoWithOffset);
    if (!isNaN(testDate.getTime())) {
      return testDate.toISOString();
    }
  }

  // Fallback
  let formattedStr = s.replace(' ', 'T');
  if (!formattedStr.includes('+') && !formattedStr.includes('Z') && !/[-+]\d{2}:\d{2}$/.test(formattedStr)) {
    formattedStr += '+04:00';
  }
  const parsedDate = new Date(formattedStr);
  if (!isNaN(parsedDate.getTime())) {
    return parsedDate.toISOString();
  }
  
  const finalFallback = new Date(s);
  return !isNaN(finalFallback.getTime()) ? finalFallback.toISOString() : new Date().toISOString();
}

// Helper to extract the last 6 digits of a phone number
function getPhoneLastSix(phone: string): string {
  if (!phone || phone === 'Не определен') return '';
  const digits = phone.replace(/\D/g, '');
  return digits.length >= 6 ? digits.slice(-6) : (digits.length >= 4 ? digits.slice(-4) : digits);
}
const getPhoneLastFour = getPhoneLastSix;

// Search the Megafon VATS API for the actual direct recording link corresponding to a communication ID
async function findRealRecordingLinkFromApi(communicationId: string, token: string): Promise<string | null> {
  try {
    const cleanToken = token.trim().replace(/^['"]|['"]$/g, '');
    const dbSnapshot = readDb();
    const authCtx = getMegafonAuthContext(dbSnapshot);
    const reportId = await getMegafonReportId(cleanToken, {
      apiUrl: authCtx.apiUrl,
      configuredReportId: authCtx.reportId,
    });
    
    let dateTill = new Date();
    let dateFrom = new Date(Date.now() - 14 * 24 * 3600 * 1000); // Standard 14 days search window
    let useNarrowWindow = false;

    try {
      const existingCall = dbSnapshot.calls.find((c: any) => 
        c.call_id === `megafon-real-${communicationId}` || 
        c.call_id === communicationId ||
        (c.call_id && c.call_id.includes(String(communicationId)))
      );
      if (existingCall && existingCall.timestamp) {
        const callDate = new Date(existingCall.timestamp);
        if (!isNaN(callDate.getTime())) {
          // Set narrow window to 12 hours before and after the call
          dateFrom = new Date(callDate.getTime() - 12 * 3600 * 1000);
          dateTill = new Date(callDate.getTime() + 12 * 3600 * 1000);
          useNarrowWindow = true;
        }
      }
    } catch (dbErr) {
      console.error('Error reading DB in findRealRecordingLinkFromApi:', dbErr);
    }

    const dateFromStr = formatDateForMegafon(dateFrom);
    const dateTillStr = formatDateForMegafon(dateTill);
    const validated = validateMegafonCallsRequestParams({
      url: authCtx.apiUrl,
      token: cleanToken,
      reportId,
      dateFrom: dateFromStr,
      dateTill: dateTillStr,
      fields: ['communication_id', 'call_records'],
      limit: useNarrowWindow ? 200 : 1000,
      method: 'get.mgf_calls',
    });

    appendLog('info', 'megafon', `[Авто-Поиск] Поиск прямой ссылки записи для ID ${communicationId} (метод get.mgf_calls, ${validated.url}, report_id=${validated.report_id}, интервал: ${validated.date_from} — ${validated.date_till})...`);
    const json = await fetchMegafon('get.mgf_calls', {
      report_id: validated.report_id,
      date_from: validated.date_from,
      date_till: validated.date_till,
      limit: validated.limit,
      fields: validated.fields,
    }, validated.token, { apiUrl: validated.url });
    
    const data = Array.isArray(json?.result?.data)
      ? json.result.data
      : (Array.isArray(json?.result) ? json.result : []);
    const matchedCall = data.find((item: any) =>
      String(item.communication_id ?? item.id ?? item.call_session_id ?? '') === String(communicationId)
    );
    if (matchedCall) {
      const directLink = extractMegafonRecordUri(matchedCall);

      if (directLink) {
        appendLog('success', 'megafon', `[Авто-Поиск] Найдена прямая ссылка на аудиозапись: ${directLink}`);
        
        // Cache retrieved direct link in database for future requests
        try {
          const db = readDb();
          const callIdx = db.calls.findIndex((c: any) => 
            c.call_id === `megafon-real-${communicationId}` || 
            c.call_id === communicationId ||
            (c.call_id && c.call_id.includes(String(communicationId)))
          );
          if (callIdx !== -1 && db.calls[callIdx].audio_url !== directLink) {
            db.calls[callIdx].audio_url = directLink;
            writeDb(db);
            appendLog('info', 'megafon', `[Авто-Поиск] Кеширована прямая ссылка в БД для звонка ${communicationId}`);
          }
        } catch (dbErr) {
          console.error('Error caching link in DB:', dbErr);
        }

        return directLink;
      }
    }
  } catch (err: any) {
    console.error(`Error in findRealRecordingLinkFromApi for ID ${communicationId}:`, sanitizeMegafonLogText(err?.message || String(err), token));
  }
  return null;
}

const AUDIO_CACHE_DIR = path.resolve(os.tmpdir(), 'lik28-audio-cache');

function getMegafonAuthContext(db: any) {
  const megafon = db?.config?.megafon || {};
  const creds = (db?.config as any)?.credentials || {};
  const envApiVersion = getEnvValue('MEGAFON_API_VERSION');
  const apiVersion = (envApiVersion || megafon.apiVersion) === 'rest_wcgp' ? 'rest_wcgp' : 'json_rpc';
  const clean = (v: any) => (typeof v === 'string' ? v.trim().replace(/^['"]|['"]$/g, '') : '');
  const apiUrl = normalizeMegafonApiUrl(
    getEnvValue('MEGAFON_API_URL') || megafon.apiUrl || creds.megafonApiUrl || DEFAULT_MEGAFON_API_URL
  );
  const reportId = resolveMegafonReportId(
    getEnvValue('MEGAFON_REPORT_ID') || megafon.reportId || creds.megafonReportId || DEFAULT_MEGAFON_REPORT_ID
  );
  const restDomain = normalizeWcgpDomain(
    getEnvValue('MEGAFON_REST_DOMAIN') || megafon.restDomain || creds.megafonRestDomain || ''
  );
  // Strict separation: NEVER cross-mix JSON-RPC token (data-api.cp.megafon.ru) with REST WCGP token (megapbx.ru)
  const jsonRpcToken = clean(
    getEnvValue('MEGAFON_TOKEN') || megafon.token || creds.megafonToken || ''
  );
  const restToken = clean(
    getEnvValue('MEGAFON_REST_TOKEN') || megafon.restToken || creds.megafonRestToken || ''
  );
  const crmToken = clean(
    getEnvValue('MEGAFON_CRM_TOKEN') || megafon.crmToken || creds.megafonCrmToken || ''
  );
  const lkLogin = clean(
    getEnvValue('MEGAFON_LK_LOGIN') || megafon.lkLogin || creds.megafonLkLogin || ''
  );
  const activeToken = apiVersion === 'rest_wcgp' ? restToken : jsonRpcToken;
  return { apiVersion, apiUrl, reportId, restDomain, jsonRpcToken, restToken, crmToken, lkLogin, activeToken };
}

function getSalonIsolationContext(db: any): SalonIsolationContext {
  const authCtx = getMegafonAuthContext(db);
  const salonName = resolveSalonName({
    envSalonName: getEnvValue('SALON_NAME'),
    configSalonName: db?.config?.salonName,
    credentialsSalonName: db?.config?.credentials?.salonName,
  });
  const salonId = resolveEffectiveSalonId({
    envSalonId: getEnvValue('SALON_ID'),
    salonName,
    restDomain: authCtx.restDomain,
    yclientsSalonId:
      getEnvValue('YCLIENTS_SALON_ID') ||
      db?.config?.credentials?.yclientsSalonId ||
      db?.config?.yclients?.salonId ||
      '',
  });
  const vatsId =
    extractVatsNumericId(authCtx.restDomain) ||
    extractVatsNumericId(authCtx.lkLogin) ||
    null;
  return {
    salonId,
    salonName,
    apiVersion: authCtx.apiVersion,
    restDomain: authCtx.restDomain,
    crmToken: authCtx.crmToken,
    vatsId,
  };
}

function extractRequestedSalonId(req: express.Request): string {
  const fromQuery = typeof req.query?.salon_id === 'string' ? req.query.salon_id : '';
  const fromBody = typeof req.body?.salon_id === 'string' ? req.body.salon_id : '';
  const fromHeader = typeof req.headers['x-salon-id'] === 'string' ? req.headers['x-salon-id'] : '';
  return (fromQuery || fromBody || fromHeader).trim();
}

function isPresignedOrTokenizedUrl(targetUrl: string): boolean {
  return /[?&](X-Amz-Signature|Signature|AWSAccessKeyId|token|access_token)=/i.test(targetUrl);
}

function resolveCandidateAudioUrl(rawUrl: string, apiVersion: string, restDomain: string): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const cleanPath = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  if (apiVersion === 'rest_wcgp' && restDomain) {
    return `https://${restDomain}${cleanPath}`;
  }
  return `https://data-api.cp.megafon.ru${cleanPath}`;
}

function isAudioPayloadValid(contentType: string, buffer: Buffer): boolean {
  if (!buffer || buffer.length < 256) return false;
  const lowerCt = (contentType || '').toLowerCase();
  if (lowerCt.includes('text/html') || lowerCt.includes('application/json') || lowerCt.includes('application/xml')) {
    return false;
  }
  const sample = buffer.toString('utf-8', 0, Math.min(200, buffer.length)).trim().toLowerCase();
  if (
    sample.startsWith('<html') ||
    sample.startsWith('<!doctype') ||
    sample.startsWith('<body') ||
    sample.startsWith('<?xml') ||
    (sample.startsWith('{') && (sample.includes('"error"') || sample.includes('"message"')))
  ) {
    return false;
  }
  return true;
}

function getAudioCacheFileKeys(callId?: string | null, audioUrl?: string | null): string[] {
  const keys: string[] = [];
  if (callId) {
    const safeId = String(callId).replace(/[^a-zA-Z0-9_-]/g, '_');
    if (safeId) keys.push(`call-${safeId}`);
  }
  if (audioUrl) {
    const hash = crypto.createHash('sha1').update(String(audioUrl)).digest('hex').slice(0, 16);
    keys.push(`url-${hash}`);
  }
  return keys;
}

function saveAudioToCache(buffer: Buffer, mimeType: string, callId?: string | null, audioUrl?: string | null): void {
  try {
    if (!buffer || buffer.length < 256) return;
    fs.mkdirSync(AUDIO_CACHE_DIR, { recursive: true });
    const keys = getAudioCacheFileKeys(callId, audioUrl);
    for (const key of keys) {
      fs.writeFileSync(path.join(AUDIO_CACHE_DIR, `${key}.bin`), buffer);
      fs.writeFileSync(
        path.join(AUDIO_CACHE_DIR, `${key}.meta.json`),
        JSON.stringify({ mimeType: mimeType || 'audio/mpeg', cachedAt: Date.now() })
      );
    }
  } catch (err) {
    console.warn('[AudioCache] Ошибка сохранения кеша аудио:', err);
  }
}

function readAudioFromCache(callId?: string | null, audioUrl?: string | null): { buffer: Buffer; mimeType: string } | null {
  try {
    if (!fs.existsSync(AUDIO_CACHE_DIR)) return null;
    const keys = getAudioCacheFileKeys(callId, audioUrl);
    for (const key of keys) {
      const binPath = path.join(AUDIO_CACHE_DIR, `${key}.bin`);
      const metaPath = path.join(AUDIO_CACHE_DIR, `${key}.meta.json`);
      if (fs.existsSync(binPath)) {
        const buffer = fs.readFileSync(binPath);
        if (buffer.length < 256) continue;
        let mimeType = 'audio/mpeg';
        if (fs.existsSync(metaPath)) {
          try {
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
            if (meta?.mimeType) mimeType = meta.mimeType;
          } catch {}
        }
        return { buffer, mimeType };
      }
    }
  } catch (err) {
    console.warn('[AudioCache] Ошибка чтения кеша аудио:', err);
  }
  return null;
}

function inferAudioExtensionFromMime(mimeType?: string): string {
  const m = (mimeType || '').toLowerCase();
  if (m.includes('wav')) return 'wav';
  if (m.includes('ogg') || m.includes('opus')) return 'ogg';
  if (m.includes('webm')) return 'webm';
  if (m.includes('mp4') || m.includes('m4a')) return 'm4a';
  return 'mp3';
}

/**
 * Шифрует оригинал телефонного звонка AES-256-GCM (.enc) и сохраняет в S3 (phone-archive/) по единому регламенту 152-ФЗ с зальными записями.
 * Коллизии исключены уникальным call_id в составе ключа. Не прерывает конвейер при ошибке или отключённом S3.
 */
async function archivePhoneCallOriginalIfNeeded(
  callId: string | undefined,
  audioBuffer: Buffer,
  mimeType: string
): Promise<string | undefined> {
  if (!callId || !audioBuffer || audioBuffer.length === 0) return undefined;
  const s3Info = getArchiveS3Client();
  if (!s3Info) return undefined;

  try {
    const db = readDb();
    const callIdx = (db.calls || []).findIndex((c: CallRecord) => c.call_id === callId);
    if (callIdx === -1) return undefined;
    const call: CallRecord = db.calls[callIdx];

    if (call.source === 'hall' || call.phone_archive_s3_key || call.audio_deleted || call.audio_archive_deleted_at) {
      return call.phone_archive_s3_key;
    }

    const ext = inferAudioExtensionFromMime(mimeType);
    const s3Key = buildPhoneArchiveS3Key({
      keyPrefix: s3Info.keyPrefix,
      timestamp: call.timestamp,
      callId,
      ext,
    });
    const sha256 = crypto.createHash('sha256').update(audioBuffer).digest('hex');

    const uploaded = await uploadEncryptedAudioOriginalToS3({
      s3Key,
      buffer: audioBuffer,
      mimeType,
      originalFilename: `${callId}.${ext}`,
      sha256,
      metadata: {
        source: 'phone',
        'call-id': callId,
        sha256,
      },
    });

    const latestDb = readDb();
    const latestIdx = (latestDb.calls || []).findIndex((c: CallRecord) => c.call_id === callId);
    if (latestIdx !== -1 && !latestDb.calls[latestIdx].phone_archive_s3_key) {
      latestDb.calls[latestIdx].phone_archive_s3_key = uploaded.s3Key;
      latestDb.calls[latestIdx].audio_archive_encrypted = true;
      if (!latestDb.calls[latestIdx].audio_sha256) {
        latestDb.calls[latestIdx].audio_sha256 = sha256;
      }
      writeDb(latestDb);
    }

    return uploaded.s3Key;
  } catch (err: any) {
    appendLog(
      'warning',
      'megafon',
      `[Phone S3 Encrypt] Не удалось зашифровать и сохранить оригинал звонка ${callId} в S3: ${err?.message || err}`
    );
    return undefined;
  }
}

// Download remote audio recording from Megafon VATS and encode as base64
async function downloadAudioAsBase64(url: string, token?: string, callId?: string): Promise<{ data: string; mimeType: string } | null> {
  try {
    const db = readDb();
    const authCtx = getMegafonAuthContext(db);
    const cleanPassedToken = token ? token.trim().replace(/^['"]|['"]$/g, '') : '';
    const candidateTokens = Array.from(new Set([
      cleanPassedToken,
      authCtx.activeToken,
      authCtx.restToken,
      authCtx.jsonRpcToken
    ].filter(Boolean)));

    // Check local cache first if callId/url already downloaded
    const cached = readAudioFromCache(callId, url);
    if (cached) {
      if (callId) {
        await archivePhoneCallOriginalIfNeeded(callId, cached.buffer, cached.mimeType);
      }
      return { data: cached.buffer.toString('base64'), mimeType: cached.mimeType };
    }

    // Extract call UUID/communication_id if present
    const reportMatch = url.match(/vats\.cp\.megafon\.ru\/reports\/mgf_calls\/([^?#/]+)/i) || 
                        url.match(/cp\.megafon\.ru\/reports\/mgf_calls\/([^?#/]+)/i) ||
                        url.match(/\/reports\/mgf_calls\/([^?#/]+)/i) ||
                        url.match(/uuid=([^?#/&]+)/i);

    const callUuid = reportMatch ? reportMatch[1] : null;

    // List of candidate URLs to try in order
    const urlsToTry: string[] = [];

    // 1. If we can resolve direct link via JSON-RPC Megafon API, put it first
    if (callUuid && authCtx.jsonRpcToken && authCtx.apiVersion !== 'rest_wcgp') {
      const directLink = await findRealRecordingLinkFromApi(callUuid, authCtx.jsonRpcToken);
      if (directLink) {
        urlsToTry.push(directLink);
      }
    }

    // 2. Add original URL
    if (url) {
      urlsToTry.push(url);
    }

    // 3. Add API endpoints for callUuid if available (JSON-RPC legacy fallback)
    if (callUuid && authCtx.apiVersion !== 'rest_wcgp') {
      urlsToTry.push(`https://vats.cp.megafon.ru/api/v1.0/records?uuid=${callUuid}`);
      urlsToTry.push(`https://data-api.cp.megafon.ru/v2.0/records/${callUuid}`);
    }

    const uniqueUrls = Array.from(new Set(urlsToTry));

    for (const rawCandidate of uniqueUrls) {
      const candidateUrl = resolveCandidateAudioUrl(rawCandidate, authCtx.apiVersion, authCtx.restDomain);
      if (!candidateUrl) continue;

      const attempts: Array<{ reqUrl: string; headers: Record<string, string> }> = [];
      const baseHeaders: Record<string, string> = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      };

      if (isPresignedOrTokenizedUrl(candidateUrl) || candidateTokens.length === 0) {
        attempts.push({ reqUrl: candidateUrl, headers: { ...baseHeaders } });
      }
      for (const tok of candidateTokens) {
        attempts.push({
          reqUrl: candidateUrl,
          headers: {
            ...baseHeaders,
            'Authorization': tok,
            'X-Authorization': tok,
            'X-Auth-Token': tok,
            'X-Token': tok,
          }
        });
        if (!isPresignedOrTokenizedUrl(candidateUrl)) {
          const sep = candidateUrl.includes('?') ? '&' : '?';
          attempts.push({
            reqUrl: `${candidateUrl}${sep}token=${encodeURIComponent(tok)}`,
            headers: {
              ...baseHeaders,
              'Authorization': tok,
              'X-Auth-Token': tok,
              'X-Token': tok,
            }
          });
        }
      }

      for (const att of attempts) {
        try {
          appendLog('info', 'megafon', `Запуск fetch для скачивания аудиозаписи с ${att.reqUrl.replace(/token=[^&]+/gi, 'token=***')}...`);
          const response = await fetch(att.reqUrl, {
            headers: att.headers,
            signal: AbortSignal.timeout(60000),
          });
          if (!response.ok) {
            appendLog('warning', 'megafon', `Не удалось скачать аудиозапись (HTTP ${response.status} ${response.statusText})`);
            continue;
          }

          const contentType = (response.headers.get('content-type') || '').toLowerCase();
          const arrayBuffer = await response.arrayBuffer();
          const buffer = Buffer.from(arrayBuffer);

          if (!isAudioPayloadValid(contentType, buffer)) {
            appendLog('warning', 'megafon', `Ответ не является аудиофайлом (${contentType || 'unknown'}, ${buffer.length} байт). Пробуем следующий вариант...`);
            continue;
          }

          const mimeType = contentType.includes('audio') ? contentType.split(';')[0] : 'audio/mpeg';
          saveAudioToCache(buffer, mimeType, callId, url);
          if (callId) {
            await archivePhoneCallOriginalIfNeeded(callId, buffer, mimeType);
          }
          appendLog('success', 'megafon', `Аудиозапись успешно загружена (${buffer.length} байт).`);
          return {
            data: buffer.toString('base64'),
            mimeType
          };
        } catch (fetchErr: any) {
          appendLog('warning', 'megafon', `Ошибка сетевого запроса при скачивании аудио: ${fetchErr.message || fetchErr}`);
        }
      }
    }
  } catch (err: any) {
    console.error(`Error in downloadAudioAsBase64 for ${url}:`, err);
  }
  return null;
}

// Helper to accurately determine call direction (incoming / outgoing)
export function determineCallDirection(item: any, transcript = '', summary = ''): 'incoming' | 'outgoing' {
  if (!item && !transcript && !summary) return 'incoming';

  // 1. Direct explicit string/object properties from Megafon VATS or webhook payload
  const candidates = [
    item?.call_direction?.value_id,
    item?.call_direction?.value,
    item?.call_direction,
    item?.direction?.value_id,
    item?.direction?.value,
    item?.direction,
    item?.call_type?.value_id,
    item?.call_type?.value,
    item?.call_type,
    item?.type?.value_id,
    item?.type?.value,
    item?.type,
    item?.kind
  ];

  for (const c of candidates) {
    if (typeof c === 'string') {
      const lower = c.trim().toLowerCase();
      if (lower === 'in' || lower === 'incoming' || lower.includes('вход') || lower === '1') {
        return 'incoming';
      }
      if (lower === 'out' || lower === 'outgoing' || lower.includes('исход') || lower === '2') {
        return 'outgoing';
      }
    } else if (typeof c === 'number') {
      if (c === 1) return 'incoming';
      if (c === 2) return 'outgoing';
    }
  }

  // 2. Megafon VATS boolean or numeric flag: received_call (1 or true => incoming)
  if (item?.received_call === true || item?.received_call === 1 || item?.received_call === '1' || item?.is_incoming === true) {
    return 'incoming';
  }

  // 3. Check summary markers
  const sumLower = (summary || item?.summary || '').toLowerCase();
  if (sumLower.includes('пропущенный входящий') || sumLower.includes('входящий')) {
    return 'incoming';
  }
  if (sumLower.includes('исходящий') || sumLower.includes('непринятый исходящий')) {
    return 'outgoing';
  }

  // 4. Check transcript dialogue initiator
  const trLower = (transcript || item?.transcript || '').toLowerCase();
  if (
    trLower.includes('салон красоты лик 28') ||
    trLower.includes('салон лик 28') ||
    trLower.includes('салон красоты лик, 28') ||
    trLower.includes('чем могу вам помочь') ||
    trLower.includes('чем я могу вам помочь') ||
    trLower.includes('чем могу помочь') ||
    trLower.includes('слушаю вас')
  ) {
    // If the manager answers with the salon greeting asking how to help, the client called in!
    return 'incoming';
  }
  if (
    trLower.includes('вас беспокоит салон') ||
    trLower.includes('беспокоит салон красоты') ||
    trLower.includes('вы у нас были записаны') ||
    trLower.includes('напоминаем о вашей записи') ||
    trLower.includes('прошу прощения, что вам не сразу перезвонила')
  ) {
    // Outbound reach from salon to client
    return 'outgoing';
  }

  // Default for beauty salon calls is incoming inquiry
  return 'incoming';
}

// Helper to parse HH:MM:SS format to seconds
function parseDurationToSeconds(durationStr: string | number): number {
  if (typeof durationStr === 'number') return durationStr;
  if (!durationStr) return 0;
  const parts = durationStr.split(':').map(Number);
  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  if (parts.length === 2) {
    return parts[0] * 60 + parts[1];
  }
  const parsed = Number(durationStr);
  return isNaN(parsed) ? 0 : parsed;
}

interface MegafonTokenRuntimeCache {
  reportId?: number | null;
  reportIdFetchedAt?: number;
}

const megafonTokenCache = new Map<string, MegafonTokenRuntimeCache>();
let isMegafonBgPollingRunning = false;
let lastMegafonBgPollAttemptAt = 0;
let megafonBgConsecutiveErrors = 0;
let lastMegafonBgErrorSignature = '';

function getMegafonTokenFingerprint(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex').slice(0, 12);
}

function resetMegafonRuntimeState(clearTokenCache = false): void {
  if (clearTokenCache) {
    megafonTokenCache.clear();
  }
  lastMegafonBgPollAttemptAt = 0;
  megafonBgConsecutiveErrors = 0;
  lastMegafonBgErrorSignature = '';
}

function getMegafonHttpStatusForError(err: any): number {
  const errorClass = err?.errorClass;
  if (errorClass === 'validation_error' || errorClass === 'params_error') return 400;
  if (errorClass === 'auth_error' || err?.isAuthError) return 401;
  if (errorClass === 'rate_limit') return 429;
  if (errorClass === 'network_timeout') return 504;
  if (errorClass === 'method_or_endpoint_error' || errorClass === 'server_error') return 502;
  return 500;
}

function normalizeMegafonRecordRef(rawRef: unknown): string | null {
  if (typeof rawRef !== 'string') return null;
  const trimmed = rawRef.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith('//') || trimmed.startsWith('/')) {
    return trimmed;
  }
  // Megafon Data API 2.0 get.mgf_calls can return call_records as plain record IDs/hashes
  return `${DEFAULT_MEGAFON_API_URL}/records/${encodeURIComponent(trimmed)}`;
}

function extractMegafonRecordUri(item: any): string | null {
  let rawUri: string | null =
    item?.file_link ||
    item?.record_url ||
    item?.link ||
    item?.audio_url ||
    item?.record ||
    null;

  if (item?.call_records) {
    if (Array.isArray(item.call_records) && item.call_records.length > 0) {
      const rec = item.call_records[0];
      if (rec) {
        rawUri =
          typeof rec === 'string'
            ? rec
            : (rec.file_link || rec.url || rec.record_url || rec.link || rec.value || rawUri);
      }
    } else if (typeof item.call_records === 'object' && item.call_records !== null) {
      if (Array.isArray(item.call_records.links) && item.call_records.links.length > 0) {
        rawUri = item.call_records.links[0];
      } else if (
        item.call_records.file_link ||
        item.call_records.url ||
        item.call_records.record_url ||
        item.call_records.link ||
        item.call_records.value
      ) {
        rawUri =
          item.call_records.file_link ||
          item.call_records.url ||
          item.call_records.record_url ||
          item.call_records.link ||
          item.call_records.value;
      }
    } else if (typeof item.call_records === 'string') {
      rawUri = item.call_records;
    }
  }

  return normalizeMegafonRecordRef(rawUri);
}

// Helper to query Megafon JSON-RPC 2.0 API (strictly https://data-api.cp.megafon.ru/v2.0, never legacy simple-api)
async function fetchMegafon(
  method: string,
  params: any,
  token: string,
  options?: { silentLog?: boolean; apiUrl?: string }
): Promise<any> {
  const rawUrl = String(options?.apiUrl || DEFAULT_MEGAFON_API_URL).trim();
  if (isForbiddenLegacyMegafonUrl(rawUrl)) {
    throw new MegafonApiError({
      errorClass: 'validation_error',
      retryable: false,
      isAuthError: false,
      url: rawUrl,
      method,
      userMessage: `Устаревший адрес ${rawUrl} запрещён. Используйте ${DEFAULT_MEGAFON_API_URL}.`,
    });
  }
  const url = normalizeMegafonApiUrl(rawUrl);
  const silentLog = Boolean(options?.silentLog);
  const mergedParams = {
    access_token: token,
    ...params,
  };

  const payload = {
    jsonrpc: '2.0',
    id: String(Date.now()),
    method,
    params: mergedParams,
  };

  const maxAttempts = 2;
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      if (!silentLog) {
        const metaParts: string[] = [];
        if (params?.report_id !== undefined) metaParts.push(`report_id=${params.report_id}`);
        if (Array.isArray(params?.fields)) metaParts.push(`fields=${params.fields.length}`);
        const metaSuffix = metaParts.length > 0 ? ` (${metaParts.join(', ')})` : '';
        appendLog(
          'info',
          'megafon',
          sanitizeMegafonLogText(
            `JSON-RPC запрос: метод ${method}, URL ${url}${metaSuffix}${attempt > 1 ? ` [повтор #${attempt}]` : ''}`,
            token
          )
        );
      }

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          'Authorization': token,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30000),
      });

      const text = await response.text();
      let json: any = null;
      try {
        json = text && text.trim() ? JSON.parse(text) : null;
      } catch {
        throw classifyMegafonJsonRpcError({
          url,
          method,
          httpStatus: response.status,
          httpStatusText: response.statusText,
          rawBodySnippet: sanitizeMegafonLogText(text, token),
        });
      }

      if (!response.ok) {
        if (json?.error) {
          throw classifyMegafonJsonRpcError({
            url,
            method,
            httpStatus: response.status,
            httpStatusText: response.statusText,
            rpcCode: json.error.code,
            rpcMessage: sanitizeMegafonLogText(String(json.error.message || JSON.stringify(json.error)), token),
            rpcMnemonic: json.error.data?.mnemonic ? String(json.error.data.mnemonic) : undefined,
            rpcField: json.error.data?.field ? String(json.error.data.field) : undefined,
          });
        }
        throw classifyMegafonJsonRpcError({
          url,
          method,
          httpStatus: response.status,
          httpStatusText: response.statusText,
        });
      }

      if (!json) {
        throw classifyMegafonJsonRpcError({
          url,
          method,
          httpStatus: response.status,
          httpStatusText: response.statusText,
          rawBodySnippet: '',
        });
      }

      if (json.error) {
        throw classifyMegafonJsonRpcError({
          url,
          method,
          httpStatus: response.status,
          rpcCode: json.error.code,
          rpcMessage: sanitizeMegafonLogText(String(json.error.message || JSON.stringify(json.error)), token),
          rpcMnemonic: json.error.data?.mnemonic ? String(json.error.data.mnemonic) : undefined,
          rpcField: json.error.data?.field ? String(json.error.data.field) : undefined,
        });
      }

      return json;
    } catch (err: any) {
      const classified =
        err instanceof MegafonApiError
          ? err
          : classifyMegafonJsonRpcError({
              url,
              method,
              networkError: err,
            });
      lastError = classified;

      const safeErrMessage = sanitizeMegafonLogText(classified.message, token);
      if (!silentLog) {
        appendLog('warning', 'megafon', `Запрос ${method} на ${url} завершился ошибкой [${classified.errorClass}]: ${safeErrMessage}`);
      } else {
        console.warn(`[Megafon JSON-RPC] ${method} (${url}) [${classified.errorClass}]:`, safeErrMessage);
      }

      if (classified.retryable && attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      throw classified;
    }
  }

  throw lastError || classifyMegafonJsonRpcError({ url, method });
}

// Resolve report_id: configured salon report_id first -> cached/discovered get.reports_list -> default 133186
async function getMegafonReportId(
  token: string,
  options?: { silentLog?: boolean; apiUrl?: string; configuredReportId?: number | null }
): Promise<number> {
  const configured = parseMegafonReportId(options?.configuredReportId);
  if (configured !== null) {
    return configured;
  }

  const silentLog = Boolean(options?.silentLog);
  const fp = getMegafonTokenFingerprint(token);
  const cached = megafonTokenCache.get(fp);
  const now = Date.now();
  const cacheTtlMs = 60 * 60 * 1000;
  if (cached?.reportId && cached.reportIdFetchedAt && now - cached.reportIdFetchedAt < cacheTtlMs) {
    return cached.reportId;
  }

  try {
    const json = await fetchMegafon('get.reports_list', {}, token, { silentLog, apiUrl: options?.apiUrl });
    const reports = Array.isArray(json.result?.data)
      ? json.result.data
      : (Array.isArray(json.result) ? json.result : []);

    const mgfCallsReport = reports.find(
      (r: any) =>
        r?.type === 'mgf_calls' ||
        r?.report_type === 'mgf_calls' ||
        /истори|звонк/i.test(String(r?.name || r?.title || ''))
    );
    const numericId = parseMegafonReportId(mgfCallsReport?.id ?? mgfCallsReport?.report_id);
    if (numericId !== null) {
      megafonTokenCache.set(fp, {
        ...cached,
        reportId: numericId,
        reportIdFetchedAt: now,
      });
      if (!silentLog) {
        appendLog('info', 'megafon', `Определён ID отчёта истории звонков через get.reports_list: ${numericId}`);
      }
      return numericId;
    }
  } catch (err: any) {
    if (err?.isAuthError) {
      throw err;
    }
    if (!silentLog) {
      appendLog(
        'warning',
        'megafon',
        `Не удалось получить report_id из get.reports_list (${sanitizeMegafonLogText(err?.message || String(err), token)}). Используется report_id по умолчанию: ${DEFAULT_MEGAFON_REPORT_ID}.`
      );
    }
  }

  return DEFAULT_MEGAFON_REPORT_ID;
}

// Query the real Megafon Cloud Platform VATS Data API 2.0 (strictly get.mgf_calls with validated required params and fields)
async function getRealMegafonCalls(
  fromDate: Date,
  toDate: Date,
  token: string,
  options?: { silentLog?: boolean; apiUrl?: string; reportId?: number | null }
): Promise<any[]> {
  const silentLog = Boolean(options?.silentLog);
  const rawApiUrl = options?.apiUrl || DEFAULT_MEGAFON_API_URL;
  const effectiveReportId =
    parseMegafonReportId(options?.reportId) ??
    (await getMegafonReportId(token, { silentLog, apiUrl: rawApiUrl }));

  if (!(fromDate instanceof Date) || isNaN(fromDate.getTime()) || !(toDate instanceof Date) || isNaN(toDate.getTime())) {
    throw new MegafonApiError({
      errorClass: 'validation_error',
      retryable: false,
      isAuthError: false,
      url: rawApiUrl,
      method: 'get.mgf_calls',
      userMessage: 'Ошибка параметров get.mgf_calls: некорректные значения дат периода опроса.',
    });
  }

  const dateFromStr = formatDateForMegafon(fromDate);
  const dateTillStr = formatDateForMegafon(toDate);

  const validated = validateMegafonCallsRequestParams({
    url: rawApiUrl,
    token,
    reportId: effectiveReportId,
    dateFrom: dateFromStr,
    dateTill: dateTillStr,
    fields: MEGAFON_MGF_CALLS_FIELDS,
    limit: 1000,
    method: 'get.mgf_calls',
  });

  if (!silentLog) {
    appendLog(
      'info',
      'megafon',
      `Запрос звонков АТС МегаФон: метод get.mgf_calls, URL ${validated.url}, report_id=${validated.report_id}, период ${validated.date_from} — ${validated.date_till}, полей: ${validated.fields.length}`
    );
  }

  try {
    const json = await fetchMegafon(
      'get.mgf_calls',
      {
        report_id: validated.report_id,
        date_from: validated.date_from,
        date_till: validated.date_till,
        limit: validated.limit,
        fields: validated.fields,
      },
      validated.token,
      { silentLog, apiUrl: validated.url }
    );

    const data = Array.isArray(json.result?.data)
      ? json.result.data
      : (Array.isArray(json.result) ? json.result : []);

    if (!silentLog) {
      appendLog(
        'success',
        'megafon',
        `Успешно получено ${data.length} звонков из АТС МегаФон (метод get.mgf_calls, URL ${validated.url}, report_id=${validated.report_id}).`
      );
      if (data.length > 0) {
        appendLog('info', 'megafon', `Поля полученного звонка: ${JSON.stringify(Object.keys(data[0]))}`);
      }
    }

    const mappedCalls = data.map((item: any) => {
      const direction = determineCallDirection(item);

      const talkDurationSec = parseDurationToSeconds(
        item.call_talk_duration ?? item.talk_duration ?? item.clean_talk_duration ?? 0
      );
      
      // True conversation status: answered ONLY if talkDurationSec > 0
      const isAnswered = talkDurationSec > 0;

      let status: 'запись готова' | 'пропущен' | 'не отвечен' = 'запись готова';
      if (!isAnswered) {
        status = direction === 'incoming' ? 'пропущен' : 'не отвечен';
      }

      let timestamp = new Date().toISOString();
      let startTimeStr = item.call_start_date_time || item.start_time;
      if (!startTimeStr && item.call_start_date && item.call_start_time) {
        startTimeStr = `${item.call_start_date} ${item.call_start_time}`;
      }
      if (startTimeStr) {
        timestamp = parseAtsDateToIso(startTimeStr);
      }

      const rawContactPhone =
        item.contact_phone_number?.value ||
        (typeof item.contact_phone_number === 'string' ? item.contact_phone_number : '') ||
        item.caller_phone_number ||
        item.called_phone_number ||
        'Не определен';
      const clientPhone = String(rawContactPhone || 'Не определен');
      let rawClientName = String(item.contact_name || item.client_name || item.contact_full_name || 'Клиент');
      
      if (rawClientName.includes('(')) {
        rawClientName = rawClientName.split('(')[0].trim();
      }
      
      const lastSix = getPhoneLastSix(clientPhone);
      const clientName = lastSix ? `${rawClientName} (${lastSix})` : rawClientName;
      
      let operatorName = 'Менеджер';
      if (item.employees && Array.isArray(item.employees) && item.employees.length > 0) {
        const names = item.employees.map((emp: any) => {
          if (typeof emp === 'string') {
            try {
              if (emp.startsWith('{')) {
                const parsed = JSON.parse(emp);
                return parsed.value || parsed.name || parsed.fullName || parsed.full_name || 'Менеджер';
              }
            } catch (e) {}
            return emp;
          }
          if (emp && typeof emp === 'object') {
            return emp.value || emp.name || emp.employee_name || emp.full_name || emp.fullName || emp.fullNameInDb || emp.login || JSON.stringify(emp);
          }
          return 'Менеджер';
        }).filter(Boolean);
        if (names.length > 0) {
          operatorName = names.join(', ');
        }
      } else {
        const singleEmp =
          item.last_answered_employee_full_name ||
          item.first_answered_employee_full_name ||
          item.employee_full_name ||
          item.employee_name ||
          item.operator_name;
        if (typeof singleEmp === 'string' && singleEmp.trim()) {
          operatorName = singleEmp.trim();
        } else if (singleEmp && typeof singleEmp === 'object') {
          operatorName = singleEmp.value || singleEmp.name || singleEmp.full_name || singleEmp.fullName || JSON.stringify(singleEmp);
        }
      }

      const rawCommId = item.communication_id ?? item.id ?? item.call_session_id ?? item.session_id;
      let recordPlayUri = extractMegafonRecordUri(item);

      // If recordPlayUri is still missing but communication_id is present, fallback to reports link
      if (!recordPlayUri && rawCommId) {
        recordPlayUri = `https://vats.cp.megafon.ru/reports/mgf_calls/${rawCommId}`;
      }

      return {
        call_id: `megafon-real-${rawCommId || Date.now() + Math.random()}`,
        communication_id: rawCommId !== undefined && rawCommId !== null ? String(rawCommId) : undefined,
        timestamp,
        duration_seconds: talkDurationSec,
        type: direction,
        is_answered: isAnswered,
        client_phone: clientPhone,
        client_name: clientName,
        operator_name: operatorName,
        transcript: isAnswered ? 'Загрузка аудиозаписи...' : '',
        status,
        record_play_uri: isAnswered ? recordPlayUri : null,
      };
    });

    // Сортируем звонки строго в хронологическом порядке (сначала самые старые звонки)
    mappedCalls.sort((a: any, b: any) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

    return mappedCalls;
  } catch (error: any) {
    if (!silentLog) {
      appendLog(
        'error',
        'megafon',
        sanitizeMegafonLogText(`Ошибка при запросе звонков из АТС: ${error?.message || error}`, token)
      );
    }
    throw error;
  }
}

// Helper to import a call record from Megafon ATS
async function importCallRecord(extCall: any): Promise<boolean> {
  const db = readDb();
  const isolationCtx = getSalonIsolationContext(db);
  const ownership = validateCallBelongsToSalon(
    {
      salon_id: extCall.salon_id,
      vats_domain: extCall.vats_domain,
      salon_scope: extCall.salon_scope,
      audio_url: extCall.audio_url,
      record_play_uri: extCall.record_play_uri,
      is_demo: extCall.is_demo,
    },
    isolationCtx
  );
  if (!ownership.belongs) {
    appendLog(
      'warning',
      'megafon',
      `[Изоляция салона] Отклонён чужой звонок ${extCall.call_id || ''}: обнаружен источник "${ownership.detectedHost || 'unknown'}", ожидается "${ownership.expectedHost || 'unknown'}".`
    );
    return false;
  }

  const resolvedVatsDomain =
    extractVatsHostFromUrl(extCall.vats_domain) ||
    extractVatsHostFromUrl(extCall.record_play_uri || extCall.audio_url) ||
    isolationCtx.restDomain ||
    undefined;
  const resolvedSalonScope = normalizeSalonScope(isolationCtx.salonName) || undefined;
  const resolvedSalonId = isolationCtx.salonId || resolvedSalonScope || 'default';

  // Check if already imported
  const existingCallIdx = db.calls.findIndex((c: any) => c.call_id === extCall.call_id);
  if (existingCallIdx !== -1) {
    const existingCall = db.calls[existingCallIdx];
    let needsUpdate = false;

    if (!existingCall.salon_id && resolvedSalonId) {
      existingCall.salon_id = resolvedSalonId;
      needsUpdate = true;
    }
    
    // Fix the incorrect demo flag
    if (extCall.call_id.startsWith('megafon-real-') && existingCall.is_demo !== false) {
      existingCall.is_demo = false;
      needsUpdate = true;
    }
    
    // Fill in missing audio_url
    if (!existingCall.audio_url && extCall.record_play_uri) {
      existingCall.audio_url = extCall.record_play_uri;
      needsUpdate = true;
    }

    // Repair the timestamp timezone if they differ
    if (extCall.timestamp && existingCall.timestamp !== extCall.timestamp) {
      existingCall.timestamp = extCall.timestamp;
      needsUpdate = true;
    }

    // Ensure consent is registered in the 152-ФЗ registry even for calls already in DB
    const csSync = readConsentStoreSync();
    const hasConsentInStore = csSync.consents.some(c => c.call_id_origin === existingCall.call_id || (existingCall.consent_id && c.consent_id === existingCall.consent_id));
    if (!existingCall.consent_id || !hasConsentInStore) {
      try {
        const rawP = existingCall.client_phone || (existingCall as any).full_phone || extCall.client_phone || '';
        const clientPhone = typeof rawP === 'object' ? (rawP.value || rawP.phone || '') : String(rawP || '');
        if (existingCall.is_answered) {
          const c = await ensureAutoConsent(clientPhone, existingCall.call_id, existingCall.type || 'incoming', existingCall.timestamp);
          existingCall.consent_id = c.consent_id;
          existingCall.consent_status = c.status as any;
          needsUpdate = true;
        } else {
          const c = await registerConsent({
            client_phone: clientPhone,
            consent_type: 'not_applicable',
            status: 'not_applicable',
            purposes: [],
            call_id: existingCall.call_id,
            call_date: existingCall.timestamp
          });
          existingCall.consent_id = c.consent_id;
          existingCall.consent_status = c.status as any;
          needsUpdate = true;
        }
      } catch (errC) {
        console.warn('[152-ФЗ] Ошибка регистрации согласия для существующего звонка:', errC);
      }
    }

    if (needsUpdate) {
      db.calls[existingCallIdx] = existingCall;
      writeDb(db);
    }

    // Return false: Call already exists in DB
    return false;
  }

  const isAnswered = extCall.is_answered && (extCall.duration_seconds > 0);
  const direction = determineCallDirection(extCall, extCall.transcript, extCall.summary);
  const isIncoming = direction === 'incoming';
  const rawExtPhone = extCall.client_phone || extCall.full_phone || '';
  const clientPhoneStr = typeof rawExtPhone === 'object' ? (rawExtPhone.value || rawExtPhone.phone || '') : String(rawExtPhone || '');
  const maskedPhone = maskPhone(clientPhoneStr || extCall.client_name || '');

  let newCall: CallRecord;

  if (!isAnswered || extCall.duration_seconds === 0) {
    // Unanswered or missed call (00:00 duration)
    newCall = {
      call_id: extCall.call_id,
      timestamp: extCall.timestamp,
      duration_seconds: 0,
      model_used: db.config.activeModel || 'GigaChat:Ultra',
      transcript: 'Звонок не состоялся. Длительность разговора 00:00 (пропущенный вызов или сброс). Запись разговора и стенограмма отсутствуют.',
      summary: isIncoming ? 'Пропущенный входящий звонок (00:00)' : 'Исходящий звонок, абонент не ответил (00:00)',
      key_facts: {
        is_dispute: false,
        dispute_reason: null,
        promises: [],
        tone_client: 'нейтральный',
        tone_manager: 'нейтральный',
        call_outcome: 'не успешно',
        booking_status: 'не применимо',
        client_issue: isIncoming ? 'Пропущенный звонок' : 'Непринятый исходящий'
      },
      booking_status: 'не применимо',
      trigger_phrases: [],
      recommendations: isIncoming 
        ? ['Рекомендуется как можно скорее перезвонить клиенту для уточнения цели обращения.'] 
        : ['Попробовать связаться с клиентом повторно в другое время.'],
      operator_score: null,
      operator_comment: isIncoming 
        ? 'Разговор не состоялся: длительность вызова 00:00. Зафиксирован пропущенный вызов.' 
        : 'Разговор не состоялся: абонент не ответил на исходящий вызов сотрудника (00:00).',
      client_name: extCall.client_name,
      client_phone: clientPhoneStr,
      full_phone: clientPhoneStr,
      client_phone_masked: maskedPhone,
      operator_name: extCall.operator_name,
      status: 'missed',
      type: direction,
      is_answered: false,
      is_demo: false,
      salon_id: resolvedSalonId,
      vats_domain: resolvedVatsDomain,
      salon_scope: resolvedSalonScope,
    };

    try {
      const consent = await registerConsent({
        client_phone: clientPhoneStr,
        consent_type: 'not_applicable',
        status: 'not_applicable',
        purposes: [],
        call_id: extCall.call_id,
        call_date: extCall.timestamp
      });
      newCall.consent_id = consent.consent_id;
      newCall.consent_status = consent.status as any;
    } catch (cErr) {
      console.warn('[152-ФЗ] Ошибка регистрации статуса пропущенного звонка:', cErr);
    }

    db.calls.unshift(newCall);
    writeDb(db);
    appendLog(
      'warning', 
      'megafon', 
      isIncoming 
        ? `Импортирован пропущенный вызов (00:00) от ${extCall.client_name} (${extCall.client_phone})`
        : `Импортирован непринятый исходящий вызов (00:00) клиенту ${extCall.client_name} (${extCall.client_phone})`
    );
    return true;
  } else if (extCall.duration_seconds < 10) {
    // Short call under 10 seconds: no dialogue held, strictly null score, no LLM fantasy
    newCall = {
      call_id: extCall.call_id,
      timestamp: extCall.timestamp,
      duration_seconds: extCall.duration_seconds,
      model_used: db.config.activeModel || 'GigaChat:Ultra',
      transcript: 'Разговор не состоялся (длительность менее 10 сек, диалог отсутствует).',
      summary: `Разговор не состоялся: длительность вызова ${extCall.duration_seconds} сек (менее 10 секунд), диалог между оператором и клиентом отсутствует.`,
      key_facts: {
        is_dispute: false,
        dispute_reason: null,
        promises: [],
        tone_client: 'нейтральный',
        tone_manager: 'нейтральный',
        call_outcome: 'не состоялся',
        booking_status: 'не применимо',
        client_issue: 'Звонок менее 10 секунд / диалог отсутствует'
      },
      booking_status: 'не применимо',
      trigger_phrases: [],
      recommendations: isIncoming 
        ? ['Рекомендуется связаться с клиентом повторно, так как разговор оборвался до 10 секунд.'] 
        : ['Попробовать связаться с клиентом повторно в другое время.'],
      operator_score: null,
      operator_comment: `Оценка не выставляется: разговор не состоялся (длительность ${extCall.duration_seconds} сек менее 10 секунд, диалог отсутствует).`,
      client_name: extCall.client_name,
      client_phone: clientPhoneStr,
      full_phone: clientPhoneStr,
      client_phone_masked: maskedPhone,
      operator_name: extCall.operator_name,
      status: 'completed',
      type: direction,
      is_answered: false,
      audio_url: extCall.record_play_uri || undefined,
      is_demo: false,
      salon_id: resolvedSalonId,
      vats_domain: resolvedVatsDomain,
      salon_scope: resolvedSalonScope,
    };

    try {
      const consent = await registerConsent({
        client_phone: clientPhoneStr,
        consent_type: isAnswered ? 'voice' : 'not_applicable',
        status: isAnswered ? 'active' : 'not_applicable',
        purposes: isAnswered ? ['quality_control', 'ai_analysis'] : [],
        call_id: extCall.call_id,
        call_date: extCall.timestamp
      });
      newCall.consent_id = consent.consent_id;
      newCall.consent_status = consent.status as any;
    } catch (cErr) {
      console.warn('[152-ФЗ] Ошибка регистрации согласия короткого звонка:', cErr);
    }

    const shortIdx = db.calls.findIndex((c: any) => c.call_id === newCall.call_id);
    if (shortIdx !== -1) {
      db.calls[shortIdx] = newCall;
    } else {
      db.calls.unshift(newCall);
    }
    db.calls = deduplicateCalls(db.calls);
    writeDb(db);
    appendLog('info', 'megafon', `Импортирован короткий звонок ${extCall.call_id} (${extCall.duration_seconds} сек < 10 сек): разговор не состоялся, оценка не выставляется.`);
    return true;
  } else {
    const megafonToken = getMegafonAuthContext(db).activeToken;

    const resolvedTimestamp = extCall.timestamp || new Date().toISOString();
    // Answered call with recording ready
    newCall = {
      call_id: extCall.call_id,
      timestamp: resolvedTimestamp,
      duration_seconds: extCall.duration_seconds,
      model_used: db.config.default_gigachat_model || 'GigaChat:Ultra',
      transcript: extCall.transcript || 'Загрузка аудиозаписи...',
      summary: 'Анализ звонка...',
      key_facts: {
        is_dispute: false,
        dispute_reason: null,
        promises: [],
        tone_client: 'нейтральный',
        tone_manager: 'нейтральный',
        call_outcome: 'успешно'
      },
      trigger_phrases: [],
      recommendations: [],
      operator_score: null,
      operator_comment: '',
      client_name: extCall.client_name,
      client_phone: clientPhoneStr,
      full_phone: clientPhoneStr,
      client_phone_masked: maskedPhone,
      operator_name: extCall.operator_name,
      status: 'processing',
      type: direction,
      is_answered: true,
      audio_url: extCall.record_play_uri || undefined,
      is_demo: false,
      salon_id: resolvedSalonId,
      vats_domain: resolvedVatsDomain,
      salon_scope: resolvedSalonScope,
    };

    try {
      const consent = await ensureAutoConsent(clientPhoneStr, extCall.call_id, extCall.type || 'incoming', resolvedTimestamp);
      newCall.consent_id = consent.consent_id;
      newCall.consent_status = consent.status as any;
    } catch (cErr) {
      console.warn('[152-ФЗ] Ошибка авто-регистрации согласия:', cErr);
    }

    const fullIdx = db.calls.findIndex((c: any) => c.call_id === newCall.call_id);
    if (fullIdx !== -1) {
      db.calls[fullIdx] = newCall;
    } else {
      db.calls.unshift(newCall);
    }
    db.calls = deduplicateCalls(db.calls);
    writeDb(db);
    appendLog('info', 'megafon', `Начат импорт записи звонка ${extCall.call_id} от клиента ${extCall.client_name}. Длительность: ${extCall.duration_seconds} сек.`);

    // Run AI analysis asynchronously
    (async () => {
      try {
        let audioBase64: { data: string; mimeType: string } | undefined = undefined;
        let audioDownloadFailed = false;

        if (extCall.record_play_uri) {
          appendLog('info', 'megafon', `Скачивание аудиозаписи звонка ${extCall.call_id} для ИИ-анализа...`);
          const audioData = await downloadAudioAsBase64(extCall.record_play_uri, megafonToken, extCall.call_id);
          if (audioData) {
            audioBase64 = audioData;
            appendLog('success', 'megafon', `Аудиозапись звонка ${extCall.call_id} успешно скачана.`);
          } else {
            audioDownloadFailed = true;
            appendLog('warning', 'megafon', `Не удалось скачать аудиозапись звонка ${extCall.call_id}. Запись будет помечена ошибкой скачивания.`);
          }
        }

        const analysisResult = await analyzeCallTextOrAudio(
          db.config.activeModel || 'GigaChat:Ultra',
          extCall.transcript,
          audioBase64,
          audioDownloadFailed,
          extCall.duration_seconds,
          undefined,
          newCall.timestamp,
          { callId: extCall.call_id }
        );

        const updatedDb = readDb();
        const callIdx = updatedDb.calls.findIndex((c: any) => c.call_id === extCall.call_id);
        
        if (callIdx !== -1) {
          const isDeferredAsr = analysisResult.status === 'needs_transcription';
          const isFailedCall = !isDeferredAsr && (audioDownloadFailed || isTechnicalErrorResult(analysisResult));
          updatedDb.calls[callIdx] = {
            ...updatedDb.calls[callIdx],
            ...analysisResult,
            status: isDeferredAsr ? 'needs_transcription' : (isFailedCall ? 'failed' : 'completed')
          } as CallRecord;
          
          const savedCall = updatedDb.calls[callIdx];
          writeDb(updatedDb);

          // Trigger real-time toast notification for managers & admins
          notifyCallAnalyzed(savedCall);

          appendLog('success', 'megafon', `Успешно импортирован звонок ${extCall.call_id} от ${extCall.client_name} (статус: ${savedCall.status})`);

          // Trigger integrations only if processing completed cleanly without technical failure
          if (!isFailedCall && savedCall.status === 'completed') {
            if (updatedDb.config.vk.enabled) {
              await sendToVk(savedCall, updatedDb.config.vk);
            }
          } else {
            appendLog('info', 'megafon', `Звонок ${extCall.call_id}: аудиозапись не сформирована или произошла ошибка, отправка в ВК отложена до успешной повторной загрузки.`);
          }
        }
      } catch (err: any) {
        const errorDb = readDb();
        const callIdx = errorDb.calls.findIndex((c: any) => c.call_id === extCall.call_id);
        if (callIdx !== -1) {
          errorDb.calls[callIdx].status = 'failed';
          errorDb.calls[callIdx].error_message = err.message || String(err);
          writeDb(errorDb);
        }
        appendLog('error', 'megafon', `Ошибка при обработке записи звонка ${extCall.call_id}: ${err.message}`);
      }
    })();

    return true;
  }
}

// Helper to check if automatic ATS polling is permitted (allowed only from 06:00 to 22:00 MSK)
function isAtsPollingAllowedTime(): boolean {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Europe/Moscow',
      hour: 'numeric',
      hour12: false
    });
    const hour = parseInt(formatter.format(new Date()), 10);
    return hour >= 6 && hour < 22;
  } catch (e) {
    const localHour = new Date().getHours();
    return localHour >= 6 && localHour < 22;
  }
}

// Background polling interval checking (with overlap guard, error backoff, and S3 anti-storm log suppression)
setInterval(async () => {
  if (isMegafonBgPollingRunning) {
    return;
  }
  isMegafonBgPollingRunning = true;
  try {
    const db = readDb();
    const megafon = db.config?.megafon;
    const authCtx = getMegafonAuthContext(db);
    const token = authCtx.jsonRpcToken;
    const restToken = authCtx.restToken;
    const activeToken = authCtx.activeToken;
    const isPollingEnabled = megafon ? (megafon.pollingEnabled !== false && megafon.active !== false) : false;

    if (activeToken && isPollingEnabled) {
      const hasCallsInDb = Array.isArray(db.calls) && db.calls.length > 0;
      const defaultPastMs = hasCallsInDb ? 3600000 * 24 : 86400000 * 7;
      const lastPollStr = megafon.lastPollingTime || new Date(Date.now() - defaultPastMs).toISOString();
      const lastPollDate = new Date(lastPollStr);

      const intervalMins = Math.max(1, parseInt(String(megafon.pollingIntervalMinutes || 15), 10));
      const intervalMs = intervalMins * 60 * 1000;
      const nowMs = Date.now();

      if (megafonBgConsecutiveErrors > 0) {
        const backoffMs = Math.min(
          60 * 60 * 1000,
          intervalMs * Math.pow(2, Math.min(megafonBgConsecutiveErrors - 1, 2))
        );
        if (nowMs - lastMegafonBgPollAttemptAt < backoffMs) {
          return;
        }
      } else if (nowMs - lastPollDate.getTime() < intervalMs) {
        return; // Not enough time has passed yet
      }

      lastMegafonBgPollAttemptAt = nowMs;
      const now = new Date(nowMs);

      // 1. Scan for calls in DB that failed due to technical errors and retry at most 1 call per cycle (max 3 auto-retries per call)
      try {
        const failedCalls = db.calls.filter((c: any) => isTechnicalFailedCall(c) && c.call_id && c.call_id.startsWith('megafon-real-') && ((c.auto_retry_count || 0) < 3));
        if (failedCalls.length > 0) {
          const callToRetry = failedCalls[0];
          const callIdx = db.calls.findIndex((c: any) => c.call_id === callToRetry.call_id);
          if (callIdx !== -1) {
            db.calls[callIdx].auto_retry_count = (db.calls[callIdx].auto_retry_count || 0) + 1;
            writeDb(db);
          }
          appendLog('info', 'megafon', `[Авто-Опрос АТС] Обнаружено звонков с неполным анализом: ${failedCalls.length}. Выполняется повторный анализ для ${callToRetry.call_id} (попытка ${((callToRetry.auto_retry_count || 0) + 1)} из 3)...`);
          try {
            await performCallReanalysis(callToRetry.call_id);
          } catch (errRetry: any) {
            console.error(`[Авто-Опрос АТС] Ошибка автоматического повтора для ${callToRetry.call_id}:`, errRetry);
          }
        }
      } catch (errFailedScan) {
        console.error('Error scanning failed calls in polling loop:', errFailedScan);
      }

      // 2. Query Megafon API for calls from lastPollDate (with 1h safety overlap, capped to max 7 days per background cycle)
      const maxWindowMs = 7 * 24 * 3600000;
      const rawFromMs = hasCallsInDb ? lastPollDate.getTime() - 1 * 3600000 : nowMs - maxWindowMs;
      const queryFromDate = new Date(Math.max(rawFromMs, nowMs - maxWindowMs));
      let newCalls: any[] = [];

      if (authCtx.apiVersion === 'rest_wcgp') {
        const domain = authCtx.restDomain;
        if (domain && restToken && isSafeWcgpHost(domain)) {
          const { calls: rows } = await getWcgpHistory(domain, restToken, {
            period: megafon.restPollingPeriod || undefined,
            start: !megafon.restPollingPeriod ? queryFromDate : undefined,
            end: !megafon.restPollingPeriod ? now : undefined
          });
          for (const row of rows) {
            const isAnswered = row.type !== 'missed' && row.duration > 0;
            const cleanClient = row.client ? row.client.replace(/\D/g, '') : '';
            const lastSix = cleanClient.length >= 6 ? cleanClient.slice(-6) : (cleanClient || (row.client ? row.client.slice(-6) : ''));
            newCalls.push({
              call_id: row.uid.startsWith('megafon-') ? row.uid : `megafon-real-${row.uid}`,
              timestamp: row.start,
              duration_seconds: row.duration,
              is_answered: isAnswered,
              type: row.type === 'out' ? 'outgoing' : 'incoming',
              client_phone: row.client,
              full_phone: row.client,
              client_name: lastSix ? `Клиент (${lastSix})` : 'Клиент',
              operator_name: row.account || 'Администратор',
              record_play_uri: normalizeWcgpRecordUrl(row.record, domain),
              vats_domain: domain,
              status: isAnswered ? 'запись готова' : 'пропущен'
            });
          }
        }
      } else {
        newCalls = await getRealMegafonCalls(queryFromDate, now, token, {
          silentLog: true,
          apiUrl: authCtx.apiUrl,
          reportId: authCtx.reportId,
        });
      }

      const wasInErrorState = megafonBgConsecutiveErrors > 0;
      megafonBgConsecutiveErrors = 0;
      lastMegafonBgErrorSignature = '';

      let importedCount = 0;
      for (const extCall of newCalls) {
        const imported = await importCallRecord(extCall);
        if (imported) {
          importedCount++;
        }
      }

      // Update lastPollingTime, lastCommunicationId watermark, and clear last polling error
      const updatedDb = readDb();
      updatedDb.config.megafon.lastPollingTime = now.toISOString();
      const nextMaxCommId = computeMaxCommunicationId(newCalls, updatedDb.config.megafon.lastCommunicationId);
      if (nextMaxCommId) {
        updatedDb.config.megafon.lastCommunicationId = nextMaxCommId;
      }
      updatedDb.config.megafon.lastPollingMethod = authCtx.apiVersion === 'rest_wcgp' ? 'rest_wcgp.history' : 'get.mgf_calls';
      updatedDb.config.megafon.lastPollingUrl = authCtx.apiVersion === 'rest_wcgp'
        ? (authCtx.restDomain ? `https://${authCtx.restDomain}/sys/crm_api.wcgp` : '')
        : authCtx.apiUrl;
      updatedDb.config.megafon.lastPollingError = undefined;
      updatedDb.config.megafon.lastPollingErrorClass = undefined;
      updatedDb.config.megafon.lastPollingErrorAt = undefined;
      await syncConsentsFromCalls(updatedDb.calls);
      writeDb(updatedDb);

      if (importedCount > 0) {
        appendLog('success', 'megafon', `[Авто-Опрос АТС] Найдено и импортировано новых звонков: ${importedCount}. Следующий опрос через ${intervalMins} мин.`);
      } else if (wasInErrorState) {
        appendLog('success', 'megafon', `[Авто-Опрос АТС] Связь с АТС Мегафон восстановлена. Новых звонков не обнаружено. Следующий опрос через ${intervalMins} мин.`);
      }
    }
  } catch (err: any) {
    megafonBgConsecutiveErrors += 1;
    const db = readDb();
    const authCtx = getMegafonAuthContext(db);
    const errMessage = sanitizeMegafonLogText(String(err?.message || err || 'Unknown error'), authCtx.activeToken);
    const errClass = err?.errorClass || 'server_error';
    const errSignature = `${errClass}:${errMessage.slice(0, 160)}`;
    const shouldWriteDbLog =
      errSignature !== lastMegafonBgErrorSignature || megafonBgConsecutiveErrors % 4 === 0;
    lastMegafonBgErrorSignature = errSignature;

    const intervalMins = Math.max(1, parseInt(String(db.config?.megafon?.pollingIntervalMinutes || 15), 10));
    const nextDelayMins = Math.min(60, intervalMins * Math.pow(2, Math.min(megafonBgConsecutiveErrors - 1, 2)));

    if (shouldWriteDbLog) {
      db.config.megafon.lastPollingError = errMessage;
      db.config.megafon.lastPollingErrorClass = errClass;
      db.config.megafon.lastPollingErrorAt = new Date().toISOString();
      db.config.megafon.lastPollingMethod = authCtx.apiVersion === 'rest_wcgp' ? 'rest_wcgp.history' : 'get.mgf_calls';
      db.config.megafon.lastPollingUrl = authCtx.apiVersion === 'rest_wcgp'
        ? (authCtx.restDomain ? `https://${authCtx.restDomain}/sys/crm_api.wcgp` : '')
        : authCtx.apiUrl;
      writeDb(db);

      const isTimeout = errClass === 'network_timeout' || errMessage.includes('Таймаут') || errMessage.includes('timeout') || err?.code === 'ECONNABORTED';
      if (isTimeout) {
        appendLog('warning', 'megafon', `[Авто-Опрос АТС] Временное ожидание ответа АТС МегаФон (${errClass}). Следующая попытка через ${nextDelayMins} мин: ${errMessage}`);
      } else {
        appendLog('warning', 'megafon', `[Авто-Опрос АТС] Сбой опроса АТС [${errClass}] (попытка #${megafonBgConsecutiveErrors}, следующая через ${nextDelayMins} мин): ${errMessage}`);
      }
    }
    console.warn(`[Background Polling Warning #${megafonBgConsecutiveErrors}, ${errClass}, retry in ${nextDelayMins}m]`, errMessage);
  } finally {
    isMegafonBgPollingRunning = false;
  }
}, 30000); // Check state every 30 seconds

// Планировщик автоматического повтора отложенных расшифровок (без повторной конвертации WAV).
// Различает классы ошибок:
// - service_unavailable (HTTP 404): плавающий интервал 30 мин → 1 ч → 3 ч (сброс до 15 мин после первого успеха), не финальный статус;
// - временные сбои (429/5xx/сеть): стандартный повтор каждые ~12 мин;
// - устаревший model_not_found: повтор по запланированному окну.
let pendingAsrSchedulerBusy = false;

async function processPendingAsrQueue(options?: { forceImmediateServiceUnavailable?: boolean }): Promise<void> {
  if (pendingAsrSchedulerBusy) return;
  pendingAsrSchedulerBusy = true;
  try {
    const db = readDb();
    const nowMs = Date.now();
    const dueCalls: Array<{
      call: CallRecord;
      retryClass: 'standard_transient' | 'http_404_backoff' | 'service_unavailable_404';
    }> = [];
    const modelNotFoundToAlert: CallRecord[] = [];

    for (const c of db.calls || []) {
      const decision = shouldAutoRetryPendingAsrCall(c, nowMs, PENDING_ASR_MAX_DEFERRED_ATTEMPTS, {
        afterRecoveryReset: asrPostRecoveryResetActive,
        forceImmediateServiceUnavailable: options?.forceImmediateServiceUnavailable,
      });
      if (decision.shouldRetry) {
        dueCalls.push({ call: c, retryClass: decision.retryClass || 'standard_transient' });
      } else if (
        (decision.skipReason === 'model_not_found' ||
          (decision.retryClass === 'http_404_backoff' && decision.skipReason === 'max_attempts_reached')) &&
        !c.pending_asr_alert_sent_at
      ) {
        modelNotFoundToAlert.push(c);
      }
    }

    // Устаревшие записи model_not_found без окна повтора — отправляем алерт в VK
    if (modelNotFoundToAlert.length > 0) {
      for (const blockedCall of modelNotFoundToAlert) {
        const failedModel = blockedCall.asr_failed_model || getGigaAmConfig().variant;
        const consecutive = Math.max(
          consecutiveAsr404Failures,
          blockedCall.asr_404_consecutive_failures || blockedCall.pending_asr_attempts || 1
        );
        appendLog(
          'warning',
          'speechkit',
          `[GigaASR Scheduler] Звонок ${blockedCall.call_id}: авто-повтор остановлен (asr_fail_reason=model_not_found, модель ${failedModel}, попыток: ${blockedCall.pending_asr_attempts || 0}).`
        );
        const alertRes =
          consecutive >= ASR_404_ALERT_CONSECUTIVE_THRESHOLD
            ? await notifyAdminAsr404Threshold({
                endpointPath: blockedCall.asr_endpoint_path || '/v1/audio/transcriptions',
                requestId: blockedCall.asr_last_request_id,
                modelName: failedModel,
                consecutiveFailures: consecutive,
                catalogVerdict: blockedCall.asr_catalog_verdict,
                catalogSummary: blockedCall.asr_catalog_summary,
                callId: blockedCall.call_id,
              })
            : await notifyAdminAsrModelNotFound(failedModel, { callId: blockedCall.call_id });
        if (alertRes.sentAt) {
          const freshDb = readDb();
          const idx = (freshDb.calls || []).findIndex((x: CallRecord) => x.call_id === blockedCall.call_id);
          if (idx !== -1) {
            freshDb.calls[idx].pending_asr_alert_sent_at = alertRes.sentAt;
            writeDb(freshDb);
          }
        }
      }
    }

    // Обрабатываем строго последовательно — по одному звонку за проход через общий семафор ASR
    for (const { call: dueCall, retryClass } of dueCalls) {
      try {
        const classLabel =
          retryClass === 'service_unavailable_404'
            ? options?.forceImmediateServiceUnavailable
              ? 'service_unavailable (восстановление ASR)'
              : `service_unavailable ${asrPostRecoveryResetActive ? '15→30→60→180' : '30→60→180'} мин`
            : retryClass === 'http_404_backoff'
            ? `404-backoff 30→60→180 мин${dueCall.asr_catalog_verdict ? `, каталог=${dueCall.asr_catalog_verdict}` : ''}`
            : `transient (${dueCall.asr_fail_reason || 'unknown'})`;
        const attemptLabel =
          retryClass === 'service_unavailable_404'
            ? `попытка ${(dueCall.pending_asr_attempts || 0) + 1}`
            : `попытка ${(dueCall.pending_asr_attempts || 0) + 1}/${PENDING_ASR_MAX_DEFERRED_ATTEMPTS}`;
        appendLog(
          'info',
          'speechkit',
          `[GigaASR Scheduler] Автоматический повтор расшифровки звонка ${dueCall.call_id} (${attemptLabel}, класс: ${classLabel}, WAV готов: ${dueCall.pending_asr_wav_ready ? 'да' : 'нет'})...`
        );
        await performCallReanalysis(dueCall.call_id, undefined, { forceRetranscribe: true });
      } catch (retryErr: any) {
        console.warn(`[GigaASR Scheduler] Ошибка при автоповторе звонка ${dueCall.call_id}:`, retryErr?.message || retryErr);
      }
    }
  } catch (schedErr: any) {
    console.warn('[GigaASR Scheduler] Сбой цикла проверки отложенных расшифровок:', schedErr?.message || schedErr);
  } finally {
    pendingAsrSchedulerBusy = false;
  }
}

setInterval(() => {
  void processPendingAsrQueue();
}, 60000);

// Ежечасная фоновая проверка доступности ASR одним дешёвым POST (1-секундный silence WAV).
// Логирует «ASR check: OK» / «ASR check: 404 (x-request-id: …)» и при восстановлении сразу запускает очередь.
let asrHealthCheckBusy = false;

async function runScheduledAsrHealthCheck(): Promise<void> {
  if (asrHealthCheckBusy) return;
  if (!isGigaAmConfigured()) return;
  asrHealthCheckBusy = true;
  try {
    const probe = await runAsrHealthCheckProbe();
    appendLog(probe.ok ? 'success' : 'warning', 'speechkit', probe.logLine);
    if (probe.status === 404 && probe.requestId) {
      lastAsr404RequestId = probe.requestId;
    }
    if (probe.ok) {
      markAsrServiceRecovered('hourly_healthcheck');
      const db = readDb();
      const pendingWaitingCount = (db.calls || []).filter(
        (c: CallRecord) =>
          c.status === 'needs_transcription' ||
          c.asr_fail_reason === 'service_unavailable' ||
          c.transcription_status === ASR_SERVICE_UNAVAILABLE_STATUS_LABEL
      ).length;
      if (pendingWaitingCount > 0) {
        appendLog(
          'info',
          'speechkit',
          `[GigaASR HealthCheck] Сервис ASR восстановлен (ASR check: OK). Немедленный запуск очереди расшифровки (звонков в ожидании: ${pendingWaitingCount})...`
        );
        await processPendingAsrQueue({ forceImmediateServiceUnavailable: true });
      }
    }
  } catch (hcErr: any) {
    console.warn('[GigaASR HealthCheck] Ошибка ежечасной проверки:', hcErr?.message || hcErr);
  } finally {
    asrHealthCheckBusy = false;
  }
}

setInterval(() => {
  void runScheduledAsrHealthCheck();
}, ASR_HEALTHCHECK_INTERVAL_MS);

// REST API ROUTES

// Health check endpoint for Docker / Container orchestrators
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', uptime: process.uptime(), timestamp: new Date().toISOString(), asrQueue: getAsrQueueStatus() });
});

// Public non-sensitive branding endpoint (loaded before authentication on login screen)
app.get('/api/public/branding', (_req, res) => {
  const db = readDb();
  const salonName = getEffectiveSalonName(db.config);
  const envSalonName = getEnvValue('SALON_NAME') || '';
  const isolationCtx = getSalonIsolationContext(db);
  const theme = detectSalonTheme(salonName);
  const salonTimeZone = resolveReportTimeZone();
  const salonTimeZoneOffset = formatUtcOffsetMinutes(getTimeZoneOffsetMinutes(new Date(), salonTimeZone));
  res.json({
    salonId: isolationCtx.salonId || 'default',
    salonName,
    envSalonName,
    theme,
    salonTimeZone,
    salonTimeZoneOffset,
    loginTitle: LOGIN_FORM_TITLE,
  });
});

// Helper to execute S3 hydration into local database stores
async function performS3Hydration(): Promise<boolean> {
  try {
    const data = await hydrateFromS3();
    if (data) {
      const s3Check = validateS3SnapshotForSalon(data, {
        envSalonName: getEnvValue('SALON_NAME'),
        envRestDomain: getEnvValue('MEGAFON_REST_DOMAIN'),
      });
      if (!s3Check.allowed) {
        console.error(`[S3 Hydration Blocked] ${s3Check.message}`);
        appendLog('error', 'security', `[S3 Изоляция] ${s3Check.message}`);
        return false;
      }

      const db = readStoreSync();
      const isolationCtx = getSalonIsolationContext(db);
      if (Array.isArray(data.calls)) {
        const filteredCalls = deduplicateCalls(data.calls).filter(
          (c: any) => validateCallBelongsToSalon(c, isolationCtx).belongs
        );
        db.calls = filteredCalls;
      }
      if (Array.isArray(data.logs)) db.logs = data.logs;
      if (data.config) db.config = { ...db.config, ...data.config };
      if (Array.isArray(data.users) && data.users.length > 0) db.users = data.users;
      if (Array.isArray(data.access_log)) db.access_log = data.access_log;
      if (Array.isArray(data.halls)) db.halls = data.halls;
      if (Array.isArray(data.hallSources)) db.hallSources = data.hallSources;
      if (Array.isArray(data.hallSegments)) db.hallSegments = data.hallSegments;
      if (Array.isArray(data.hallUnsorted)) db.hallUnsorted = data.hallUnsorted;
      if (Array.isArray(data.hallDailyStats)) db.hallDailyStats = data.hallDailyStats;
      if (data.batchQueue && (!db.batchQueue || db.batchQueue.status === 'idle' || db.batchQueue.status === 'completed')) {
        db.batchQueue = data.batchQueue;
      }
      // Deployment server environment variables always take precedence over older S3 backup snapshots
      hydrateStoreFromServerEnv(db);
      await writeStore(db);

      if (Array.isArray(data.consents)) {
        const consentStore = readConsentStoreSync();
        consentStore.consents = data.consents;
        await writeConsentStore(consentStore);
      }
      return true;
    }
    return false;
  } catch (err) {
    console.error('[S3 Hydration Error]', err);
    return false;
  }
}

function getFallbackS3StoreKey(): string {
  const rawPrefix = (process.env.S3_KEY_PREFIX || '').trim().replace(/^\/+/, '');
  const normalizedPrefix = rawPrefix ? (rawPrefix.endsWith('/') ? rawPrefix : `${rawPrefix}/`) : '';
  return `${normalizedPrefix}data-store.enc`;
}

// S3 Storage Status & Sync endpoints
app.get('/api/s3/status', async (req, res) => {
  try {
    const status = await getSyncStatus();
    res.json({
      configured: status.connected,
      bucket: status.bucket,
      endpoint: status.endpoint,
      key: status.key,
      lastSync: status.synced_at,
      lastError: status.error || null,
      ...status
    });
  } catch (err: any) {
    res.status(500).json({
      configured: false,
      connected: false,
      bucket: '—',
      endpoint: '',
      key: getFallbackS3StoreKey(),
      synced_at: null,
      error: err?.message || 'Ошибка получения статуса S3',
    });
  }
});

app.get('/api/sync/status', async (req, res) => {
  try {
    const status = await getSyncStatus();
    res.json(status);
  } catch (err: any) {
    res.status(500).json({
      bucket: '—',
      key: getFallbackS3StoreKey(),
      endpoint: '',
      connected: false,
      synced_at: null,
      error: err?.message || 'Ошибка получения статуса S3',
    });
  }
});

app.post('/api/s3/sync', async (req, res) => {
  try {
    const result = await manualSync(getFullDataForSync);
    return res.json({
      success: result.ok,
      message: `База данных успешно сохранена в S3 timeweb.cloud (${result.size_bytes} байт)`,
      lastSync: result.synced_at
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: `Ошибка записи в S3: ${err.message || err}` });
  }
});

app.post('/api/sync', async (req, res) => {
  try {
    const result = await manualSync(getFullDataForSync);
    return res.json(result);
  } catch (err: any) {
    return res.status(500).json({ ok: false, error: err.message || String(err) });
  }
});

app.post('/api/s3/pull', async (req, res) => {
  try {
    const ok = await performS3Hydration();
    if (ok) {
      const db = readStoreSync();
      return res.json({ success: true, message: 'Данные успешно загружены из S3 timeweb.cloud', callsCount: db.calls?.length || 0 });
    } else {
      return res.status(404).json({ success: false, message: 'Данные в S3 не найдены или произошла ошибка' });
    }
  } catch (err: any) {
    return res.status(500).json({ success: false, message: `Ошибка получения данных из S3: ${err.message || err}` });
  }
});

// Proxy endpoint to securely fetch Megafon audio recordings (both JSON-RPC v1 and REST WCGP v2) with HTTP Range streaming
app.get('/api/megafon-ats/record-proxy', async (req, res) => {
  const audioUrl = req.query.url as string;
  const queryCallId = (req.query.callId as string) || '';
  const forceDownload = req.query.download === '1' || req.query.download === 'true';
  if (!audioUrl && !queryCallId) {
    return res.status(400).send('Missing url or callId parameter');
  }

  const sendAudioBuffer = (buffer: Buffer, mimeType: string, filenameBase: string) => {
    const cleanFilename = /\.(mp3|ogg|wav|m4a|opus)$/i.test(filenameBase) ? filenameBase : `${filenameBase}.mp3`;
    const disposition = forceDownload ? 'attachment' : 'inline';
    res.setHeader('Content-Type', mimeType || 'audio/mpeg');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Content-Disposition', `${disposition}; filename="${encodeURIComponent(cleanFilename)}"`);

    const rangeHeader = req.headers.range;
    const total = buffer.length;
    if (rangeHeader && /^bytes=\d*-\d*$/i.test(rangeHeader.trim())) {
      const match = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/i);
      const start = match && match[1] ? parseInt(match[1], 10) : 0;
      const end = match && match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
      if (start >= 0 && start <= end && start < total) {
        const chunk = buffer.subarray(start, end + 1);
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', String(chunk.length));
        return res.send(chunk);
      }
      return res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
    }

    res.setHeader('Content-Length', String(total));
    return res.send(buffer);
  };

  try {
    const db = readDb();
    const authCtx = getMegafonAuthContext(db);

    if (queryCallId) {
      const existingById = (db.calls || []).find((c: any) => c.call_id === queryCallId);
      if (existingById?.audio_deleted || existingById?.audio_archive_deleted_at) {
        return res.status(410).send('Аудиозапись удалена по истечении срока хранения (152-ФЗ)');
      }
    }

    // Check if call is already in cache
    const cached = readAudioFromCache(queryCallId, audioUrl);
    if (cached) {
      const fallbackName = queryCallId ? `megafon-call-${queryCallId}.mp3` : 'recording.mp3';
      return sendAudioBuffer(cached.buffer, cached.mimeType, fallbackName);
    }

    let resolvedInputUrl = audioUrl || '';
    if (!resolvedInputUrl && queryCallId) {
      const existing = (db.calls || []).find((c: any) => c.call_id === queryCallId);
      resolvedInputUrl = existing?.audio_url || '';
    }
    if (!resolvedInputUrl) {
      return res.status(404).send('Recording URL not found');
    }

    let finalUrl = resolvedInputUrl;
    let callId: string | null = queryCallId || null;

    // Auto-detect and transform Megafon v1 report web links to API direct download links
    const reportMatch = resolvedInputUrl.match(/vats\.cp\.megafon\.ru\/reports\/mgf_calls\/([^?#/]+)/i) ||
                        resolvedInputUrl.match(/cp\.megafon\.ru\/reports\/mgf_calls\/([^?#/]+)/i) ||
                        resolvedInputUrl.match(/\/reports\/mgf_calls\/([^?#/]+)/i) ||
                        resolvedInputUrl.match(/uuid=([^?#/&]+)/i);

    if (reportMatch && reportMatch[1]) {
      callId = callId || reportMatch[1];
      if (authCtx.jsonRpcToken) {
        const directLink = await findRealRecordingLinkFromApi(reportMatch[1], authCtx.jsonRpcToken);
        if (directLink) {
          finalUrl = directLink;
        } else {
          finalUrl = `https://vats.cp.megafon.ru/api/v1.0/records?uuid=${reportMatch[1]}`;
        }
      } else {
        finalUrl = `https://vats.cp.megafon.ru/api/v1.0/records?uuid=${reportMatch[1]}`;
      }
    } else {
      finalUrl = resolveCandidateAudioUrl(resolvedInputUrl, authCtx.apiVersion, authCtx.restDomain);
    }

    const tokensToTry = Array.from(new Set([
      authCtx.activeToken,
      authCtx.restToken,
      authCtx.jsonRpcToken
    ].filter(Boolean)));

    const attempts: Array<{ url: string; headers: Record<string, string> }> = [];
    const baseHeaders: Record<string, string> = {
      'User-Agent': 'CallQA-Audio-Proxy/1.0'
    };

    if (isPresignedOrTokenizedUrl(finalUrl) || tokensToTry.length === 0) {
      attempts.push({ url: finalUrl, headers: { ...baseHeaders } });
    }
    for (const tok of tokensToTry) {
      attempts.push({
        url: finalUrl,
        headers: {
          ...baseHeaders,
          'Authorization': tok,
          'X-Authorization': tok,
          'X-Auth-Token': tok,
          'X-Token': tok,
        }
      });
      if (!isPresignedOrTokenizedUrl(finalUrl)) {
        const sep = finalUrl.includes('?') ? '&' : '?';
        attempts.push({
          url: `${finalUrl}${sep}token=${encodeURIComponent(tok)}`,
          headers: {
            ...baseHeaders,
            'Authorization': tok,
            'X-Auth-Token': tok,
            'X-Token': tok,
          }
        });
      }
    }

    let lastStatus = 502;
    let lastStatusText = 'Unable to fetch audio from ATS';
    let lastHtmlError = false;

    for (const att of attempts) {
      try {
        appendLog('info', 'megafon', `Запрос проксирования аудиозаписи: ${att.url.replace(/token=[^&]+/gi, 'token=***')}`);
        const response = await fetch(att.url, {
          headers: att.headers,
          signal: AbortSignal.timeout(60000),
        });
        if (!response.ok) {
          lastStatus = response.status;
          lastStatusText = response.statusText;
          continue;
        }

        const contentType = (response.headers.get('content-type') || 'audio/mpeg').toLowerCase();
        const arrayBuffer = await response.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);

        if (!isAudioPayloadValid(contentType, buffer)) {
          if (contentType.includes('text/html')) lastHtmlError = true;
          continue;
        }

        const cleanMime = contentType.includes('audio') ? contentType.split(';')[0] : 'audio/mpeg';
        saveAudioToCache(buffer, cleanMime, callId, resolvedInputUrl);

        const filename = callId ? `megafon-call-${callId}.mp3` : (path.basename(finalUrl.split('?')[0]) || 'recording.mp3');
        return sendAudioBuffer(buffer, cleanMime, filename);
      } catch (fetchErr: any) {
        lastStatusText = fetchErr?.message || String(fetchErr);
      }
    }

    if (lastHtmlError) {
      appendLog('error', 'megafon', `Ссылка на аудиозапись вернула HTML-страницу вместо аудиофайла.`);
      return res.status(400).send('Ошибка: Ссылка ведет на веб-страницу личного кабинета Мегафона, а не на прямой аудиофайл.');
    }

    appendLog('error', 'megafon', `Не удалось проксировать запись: ${lastStatus} ${lastStatusText}`);
    return res.status(lastStatus).send(`Failed to fetch audio: ${lastStatusText}`);
  } catch (error: any) {
    console.error('Error proxying audio:', error);
    res.status(500).send(`Internal server error: ${error.message}`);
  }
});

// Simulated/Real external Megafon API call list
app.get('/api/megafon-ats/calls', async (req, res) => {
  const fromDate = req.query.from ? new Date(req.query.from as string) : new Date(Date.now() - 3600000 * 12);
  const toDate = req.query.to ? new Date(req.query.to as string) : new Date();
  
  const db = readDb();
  const authCtx = getMegafonAuthContext(db);

  try {
    const calls = await getRealMegafonCalls(fromDate, toDate, authCtx.jsonRpcToken, {
      apiUrl: authCtx.apiUrl,
      reportId: authCtx.reportId,
    });
    res.json(calls);
  } catch (err: any) {
    const safeMsg = sanitizeMegafonLogText(err?.message || String(err), authCtx.jsonRpcToken);
    res.status(getMegafonHttpStatusForError(err)).json({
      error: 'Ошибка получения списка звонков из АТС',
      errorClass: err?.errorClass || 'server_error',
      details: safeMsg,
    });
  }
});

// Helper to get effective Megafon token from db config or env
function getEffectiveMegafonToken(db: any): string {
  return getMegafonAuthContext(db).activeToken;
}

// Manual period load trigger
app.post('/api/calls/fetch-period', async (req, res) => {
  const from = req.body?.from || req.body?.start;
  const to = req.body?.to || req.body?.end;
  
  if (!from || !to) {
    return res.status(400).json({ success: false, errorClass: 'validation_error', error: 'Параметры периода ("from" / "to") обязательны' });
  }

  const fromDate = new Date(from);
  const toDate = new Date(to);
  
  const db = readDb();
  const authCtx = getMegafonAuthContext(db);
  const token = authCtx.jsonRpcToken;

  if (!token || token.includes('example') || token.includes('placeholder') || token.length < 10) {
    appendLog('warning', 'megafon', 'Ручной импорт звонков: токен МегаФон не настроен или содержит шаблонное значение.');
    return res.status(400).json({ 
      success: false, 
      errorClass: 'validation_error',
      error: 'Токен АТС МегаФон не настроен. Пожалуйста, укажите действующий токен в панели администратора (вкладка «Токены и ключи»).',
      imported: 0,
      importedCount: 0
    });
  }

  appendLog('info', 'megafon', `Запущен ручной импорт звонков (метод get.mgf_calls, URL ${authCtx.apiUrl}, report_id=${authCtx.reportId}) за период с ${fromDate.toLocaleString()} по ${toDate.toLocaleString()}.`);

  try {
    const periodCalls = await getRealMegafonCalls(fromDate, toDate, token, {
      apiUrl: authCtx.apiUrl,
      reportId: authCtx.reportId,
    });

    let importedCount = 0;
    for (const extCall of periodCalls) {
      const imported = await importCallRecord(extCall);
      if (imported) {
        importedCount++;
      }
    }

    const updatedDb = readDb();
    const nextMaxCommId = computeMaxCommunicationId(periodCalls, updatedDb.config.megafon.lastCommunicationId);
    if (nextMaxCommId) {
      updatedDb.config.megafon.lastCommunicationId = nextMaxCommId;
    }
    updatedDb.config.megafon.lastPollingMethod = 'get.mgf_calls';
    updatedDb.config.megafon.lastPollingUrl = authCtx.apiUrl;
    updatedDb.config.megafon.lastPollingError = undefined;
    updatedDb.config.megafon.lastPollingErrorClass = undefined;
    updatedDb.config.megafon.lastPollingErrorAt = undefined;
    await syncConsentsFromCalls(updatedDb.calls);
    writeDb(updatedDb);

    return res.json({
      success: true,
      found: periodCalls.length,
      imported: importedCount,
      importedCount: importedCount,
      lastCommunicationId: updatedDb.config.megafon.lastCommunicationId,
      message: `Импорт завершен. Добавлено новых звонков: ${importedCount} из ${periodCalls.length} найденных.`
    });
  } catch (err: any) {
    const safeMsg = sanitizeMegafonLogText(err?.message || String(err), token);
    const errClass = err?.errorClass || 'server_error';
    const errDb = readDb();
    errDb.config.megafon.lastPollingError = safeMsg;
    errDb.config.megafon.lastPollingErrorClass = errClass;
    errDb.config.megafon.lastPollingErrorAt = new Date().toISOString();
    errDb.config.megafon.lastPollingMethod = 'get.mgf_calls';
    errDb.config.megafon.lastPollingUrl = authCtx.apiUrl;
    writeDb(errDb);

    appendLog('error', 'megafon', `Ошибка импорта звонков [${errClass}]: ${safeMsg}`);
    return res.status(getMegafonHttpStatusForError(err)).json({ 
      success: false, 
      errorClass: errClass,
      error: `Ошибка ручного импорта звонков: ${safeMsg}`, 
      details: safeMsg 
    });
  }
});

// Manual trigger for poll check (supports both /api/calls/fetch-poll and /api/calls/poll-now)
const handleAtsPoll = async (req: express.Request, res: express.Response) => {
  const db = readDb();
  const authCtx = getMegafonAuthContext(db);
  const token = authCtx.jsonRpcToken;
  const isRestMode = authCtx.apiVersion === 'rest_wcgp';
  const effectiveRestDomain = authCtx.restDomain;
  const effectiveRestToken = authCtx.restToken;

  if (isRestMode) {
    if (!effectiveRestDomain || !effectiveRestToken) {
      appendLog('warning', 'megafon', 'Попытка опроса ВАТС REST: не настроен домен или токен ВАТС.');
      return res.status(400).json({
        success: false,
        errorClass: 'validation_error',
        error: 'В режиме REST API МегаФон необходимо указать домен ВАТС (например: vatsXXXXX.megapbx.ru) и токен.',
        imported: 0,
        importedCount: 0
      });
    }
  } else {
    if (!token || token.includes('example') || token.includes('placeholder') || token.length < 10) {
      appendLog('warning', 'megafon', 'Попытка опроса АТС: токен МегаФон не настроен или содержит шаблонное значение.');
      return res.status(400).json({
        success: false,
        errorClass: 'validation_error',
        error: 'Токен АТС МегаФон не настроен. Пожалуйста, укажите действующий токен в панели администратора (вкладка «Токены и ключи»).',
        imported: 0,
        importedCount: 0
      });
    }
  }

  let fromDate: Date;
  let toDate: Date;

  const hasCallsInDb = Array.isArray(db.calls) && db.calls.length > 0;
  const defaultPastMs = hasCallsInDb ? 3600000 * 24 : 86400000 * 30;

  if (req.body?.start || req.body?.from) {
    fromDate = new Date(req.body.start || req.body.from);
    toDate = req.body?.end || req.body?.to ? new Date(req.body.end || req.body.to) : new Date();
  } else {
    const lastPollStr = db.config.megafon.lastPollingTime || new Date(Date.now() - defaultPastMs).toISOString();
    const lastPollDate = new Date(lastPollStr);
    fromDate = hasCallsInDb ? new Date(lastPollDate.getTime() - 1 * 3600000) : new Date(Date.now() - 86400000 * 30);
    toDate = new Date();
  }

  appendLog(
    'info',
    'megafon',
    `Ручной запуск опроса АТС (${isRestMode ? 'REST WCGP' : `JSON-RPC get.mgf_calls, ${authCtx.apiUrl}, report_id=${authCtx.reportId}`}) с ${fromDate.toLocaleString()} по ${toDate.toLocaleString()}`
  );

  try {
    let newCalls: any[] = [];

    if (isRestMode) {
      appendLog('info', 'megafon', `[ВАТС REST] Выгрузка истории звонков из ${effectiveRestDomain}...`);
      const period = req.body?.period || db.config?.megafon?.restPollingPeriod;
      const { calls: rows } = await getWcgpHistory(effectiveRestDomain, effectiveRestToken, {
        period: period || undefined,
        start: !period ? fromDate : undefined,
        end: !period ? toDate : undefined
      });
      appendLog('info', 'megafon', `[ВАТС REST] Получено записей звонков из истории: ${rows.length}`);
      for (const row of rows) {
        const isAnswered = row.type !== 'missed' && row.duration > 0;
        const cleanClient = row.client ? row.client.replace(/\D/g, '') : '';
        const lastSix = cleanClient.length >= 6 ? cleanClient.slice(-6) : (cleanClient || (row.client ? row.client.slice(-6) : ''));
        newCalls.push({
          call_id: row.uid.startsWith('megafon-') ? row.uid : `megafon-real-${row.uid}`,
          timestamp: row.start,
          duration_seconds: row.duration,
          is_answered: isAnswered,
          type: row.type === 'out' ? 'outgoing' : 'incoming',
          client_phone: row.client,
          full_phone: row.client,
          client_name: lastSix ? `Клиент (${lastSix})` : 'Клиент',
          operator_name: row.account || 'Администратор',
          record_play_uri: normalizeWcgpRecordUrl(row.record, effectiveRestDomain),
          vats_domain: effectiveRestDomain,
          status: isAnswered ? 'запись готова' : 'пропущен'
        });
      }
    } else {
      newCalls = await getRealMegafonCalls(fromDate, toDate, token, {
        apiUrl: authCtx.apiUrl,
        reportId: authCtx.reportId,
      });
    }

    let importedCount = 0;
    for (const extCall of newCalls) {
      const imported = await importCallRecord(extCall);
      if (imported) {
        importedCount++;
      }
    }

    const updatedDb = readDb();
    updatedDb.config.megafon.lastPollingTime = toDate.toISOString();
    const nextMaxCommId = computeMaxCommunicationId(newCalls, updatedDb.config.megafon.lastCommunicationId);
    if (nextMaxCommId) {
      updatedDb.config.megafon.lastCommunicationId = nextMaxCommId;
    }
    updatedDb.config.megafon.lastPollingMethod = isRestMode ? 'rest_wcgp.history' : 'get.mgf_calls';
    updatedDb.config.megafon.lastPollingUrl = isRestMode
      ? `https://${effectiveRestDomain}/sys/crm_api.wcgp`
      : authCtx.apiUrl;
    updatedDb.config.megafon.lastPollingError = undefined;
    updatedDb.config.megafon.lastPollingErrorClass = undefined;
    updatedDb.config.megafon.lastPollingErrorAt = undefined;
    await syncConsentsFromCalls(updatedDb.calls);
    writeDb(updatedDb);
    resetMegafonRuntimeState(false);

    return res.json({
      success: true,
      imported: importedCount,
      importedCount: importedCount,
      found: newCalls.length,
      lastPollingTime: updatedDb.config.megafon.lastPollingTime,
      lastCommunicationId: updatedDb.config.megafon.lastCommunicationId,
      message: `Опрос завершен: добавлено новых звонков: ${importedCount} из ${newCalls.length} найденных.`
    });
  } catch (err: any) {
    const safeMsg = sanitizeMegafonLogText(err?.message || String(err), authCtx.activeToken);
    const errClass = err?.errorClass || 'server_error';
    const errDb = readDb();
    errDb.config.megafon.lastPollingError = safeMsg;
    errDb.config.megafon.lastPollingErrorClass = errClass;
    errDb.config.megafon.lastPollingErrorAt = new Date().toISOString();
    errDb.config.megafon.lastPollingMethod = isRestMode ? 'rest_wcgp.history' : 'get.mgf_calls';
    errDb.config.megafon.lastPollingUrl = isRestMode
      ? (effectiveRestDomain ? `https://${effectiveRestDomain}/sys/crm_api.wcgp` : '')
      : authCtx.apiUrl;
    writeDb(errDb);

    appendLog('error', 'megafon', `Ошибка опроса АТС [${errClass}]: ${safeMsg}`);
    return res.status(getMegafonHttpStatusForError(err)).json({ 
      success: false, 
      errorClass: errClass,
      error: `Ошибка опроса АТС МегаФон: ${safeMsg}`, 
      details: safeMsg 
    });
  }
};

// Megafon VATS REST CRM API Webhook Handler (по приложенной документации REST API ВАТС)
async function handleMegafonWcgpWebhook(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  const db = readDb();
  const authCtx = getMegafonAuthContext(db);

  // Extract parameters (support urlencoded body, json body, query)
  const body = req.body || {};
  const query = req.query || {};
  const cmd = String(body.cmd || query.cmd || '').trim().toLowerCase();

  // If this is a non-WCGP JSON webhook POST to /api/calls/webhook (no `cmd`), hand off to the JSON webhook handler
  if (req.path === '/api/calls/webhook' && req.method === 'POST' && !cmd) {
    return next();
  }

  if (req.method === 'GET' && !cmd) {
    return res.status(200).json({
      status: 'ok',
      service: 'CallQA Megafon REST Integration Webhook',
      timestamp: new Date().toISOString()
    });
  }

  // Strict WCGP authentication & cross-salon VATS isolation check
  const incomingCrmToken = String(body.crm_token || query.crm_token || '').trim();
  const rawIncomingLink = String(
    body.link || body.record || body.record_url || body.audio_url || body.url ||
    query.link || query.record || query.record_url || query.audio_url || ''
  ).trim();
  const rawIncomingDomain = String(body.domain || body.vats || query.domain || query.vats || '').trim();

  const webhookValidation = validateWcgpWebhookOrigin({
    cmd,
    incomingCrmToken,
    incomingRecordUrl: rawIncomingLink,
    incomingDomain: rawIncomingDomain,
    expectedCrmToken: authCtx.crmToken,
    expectedRestDomain: authCtx.restDomain,
  });

  if (!webhookValidation.allowed) {
    appendLog(
      'warning',
      'megafon',
      `[ВАТС REST] Отклонён вебхук cmd=${cmd || 'unknown'}: ${webhookValidation.message || webhookValidation.reason}`
    );
    return res.status(webhookValidation.httpStatus || 401).json({
      error: webhookValidation.message || 'Invalid token',
    });
  }

  appendLog('info', 'megafon', `[ВАТС REST Webhook] Получена команда: cmd=${cmd || 'не указан'}`);

  // 4.1 Команда history (POST)
  if (cmd === 'history') {
    const callid = String(body.callid || query.callid || '').trim();
    if (!callid) {
      return res.status(400).json({ error: 'Invalid parameters: missing callid' });
    }

    const typeStr = String(body.type || query.type || 'in').toLowerCase();
    const status = String(body.status || query.status || 'Success').trim();
    const phone = String(body.phone || query.phone || '').trim();
    const user = String(body.user || query.user || '').trim();
    const groupRealName = String(body.groupRealName || query.groupRealName || '').trim();
    const ext = String(body.ext || query.ext || '').trim();
    const duration = Number(body.duration || query.duration || 0);
    const rawLink = rawIncomingLink;
    const start = String(body.start || query.start || '').trim();

    const isAnswered = status === 'Success' && duration > 0;
    const direction = typeStr === 'out' ? 'outgoing' : 'incoming';

    const cleanPhoneDigits = phone.replace(/\D/g, '');
    const lastSix = cleanPhoneDigits.length >= 6 ? cleanPhoneDigits.slice(-6) : (cleanPhoneDigits || phone.slice(-6));
    const clientName = lastSix ? `Клиент (${lastSix})` : 'Клиент';
    const operatorName = user ? (ext ? `${user} (доб. ${ext})` : user) : (groupRealName || 'Администратор');

    const extCall: any = {
      call_id: callid.startsWith('megafon-') ? callid : `megafon-real-${callid}`,
      timestamp: parseWcgpDate(start),
      duration_seconds: duration,
      is_answered: isAnswered,
      type: direction,
      client_phone: phone,
      full_phone: phone,
      client_name: clientName,
      operator_name: operatorName,
      record_play_uri: normalizeWcgpRecordUrl(rawLink, authCtx.restDomain),
      vats_domain: webhookValidation.detectedVatsHost || authCtx.restDomain || undefined,
      status: isAnswered ? 'запись готова' : 'пропущен'
    };

    try {
      const imported = await importCallRecord(extCall);
      appendLog(
        'success',
        'megafon',
        `[ВАТС REST Webhook] Звонок #${callid} успешно принят (статус: ${status}, длит: ${duration}с, ${imported ? 'новый' : 'обновлен'}).`
      );
      return res.status(200).send('OK');
    } catch (err: any) {
      appendLog('error', 'megafon', `[ВАТС REST Webhook] Ошибка сохранения #${callid}: ${err.message || err}`);
      return res.status(500).json({ error: 'Internal server error', details: err.message });
    }
  }

  // 4.2 Команда event (POST)
  if (cmd === 'event') {
    const eventType = String(body.type || query.type || '').trim().toUpperCase();
    const phone = String(body.phone || query.phone || '').trim();
    const user = String(body.user || query.user || '').trim();
    const callid = String(body.callid || query.callid || '').trim();

    appendLog('info', 'megafon', `[ВАТС Событие] ${eventType}: звонок #${callid}, клиент ${maskPhone(phone)}, сотрудник ${user || 'не указан'}`);

    if (eventType === 'INCOMING') {
      broadcastNotification({
        id: `ev-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        call_id: callid ? `megafon-real-${callid}` : `call-${Date.now()}`,
        timestamp: new Date().toISOString(),
        type: 'incoming_call',
        title: 'Входящий звонок в салон',
        message: `Поступил входящий звонок от клиента ${maskPhone(phone)}. Ответственный сотрудник: ${user || 'свободный администратор'}.`,
        client_name: maskPhone(phone),
        client_phone_masked: maskPhone(phone),
        operator_name: user || 'Администратор',
        read: false
      });
    }

    return res.status(200).send('OK');
  }

  // 4.3 Команда contact (POST)
  if (cmd === 'contact') {
    const phone = String(body.phone || query.phone || '').trim();
    let contactName = 'Клиент';
    let responsible = 'admin';

    if (phone) {
      const cleanPhone = phone.replace(/[^0-9]/g, '');
      const existingCall = db.calls.find((c: any) => {
        const p = String(c.client_phone || c.full_phone || '').replace(/[^0-9]/g, '');
        return p && cleanPhone && (p.endsWith(cleanPhone) || cleanPhone.endsWith(p));
      });

      if (existingCall) {
        contactName = existingCall.client_name || `Клиент (${cleanPhone.length >= 6 ? cleanPhone.slice(-6) : cleanPhone})`;
        responsible = existingCall.operator_name || 'admin';
      } else {
        contactName = `Клиент (${cleanPhone.length >= 6 ? cleanPhone.slice(-6) : cleanPhone})`;
      }
    }

    return res.status(200).json({
      contact_name: contactName,
      responsible
    });
  }

  // 4.4 Команда rating (POST)
  if (cmd === 'rating') {
    const callid = String(body.callid || query.callid || '').trim();
    const ratingVal = Number(body.rating || query.rating || 0);

    if (callid) {
      const targetId = callid.startsWith('megafon-') ? callid : `megafon-real-${callid}`;
      const cIdx = db.calls.findIndex((c: any) => c.call_id === targetId || c.call_id === callid);
      if (cIdx !== -1) {
        db.calls[cIdx].operator_score = ratingVal;
        writeDb(db);
        appendLog('info', 'megafon', `[ВАТС Оценка] Для звонка #${callid} зафиксирована оценка клиента: ${ratingVal}/10`);
      }
    }

    return res.status(200).send('OK');
  }

  if (req.method === 'GET' && !cmd) {
    return res.status(200).json({
      status: 'ok',
      service: 'CallQA Megafon REST Integration Webhook',
      timestamp: new Date().toISOString()
    });
  }

  return res.status(400).json({ error: 'Invalid parameters: unsupported cmd' });
}

// REST Webhook endpoints (поддерживаются все пути из документации и настроек)
app.all('/crm_integration.php', handleMegafonWcgpWebhook);
app.all('/api/calls/webhook', handleMegafonWcgpWebhook);
app.all('/api/vats/webhook', handleMegafonWcgpWebhook);
app.all('/api/megafon/rest/webhook', handleMegafonWcgpWebhook);

// Dedicated endpoints for REST WCGP testing and management (restricted to admin/manager)
app.post('/api/megafon/rest/test-connection', requireRole(['admin', 'manager']), async (req, res) => {
  const db = readDb();
  const authCtx = getMegafonAuthContext(db);
  const domain = String(req.body?.domain || authCtx.restDomain || '').trim();
  const token = String(req.body?.token || authCtx.restToken || '').trim();

  if (!domain || !token) {
    return res.status(400).json({
      success: false,
      error: 'Укажите домен ВАТС (например: vatsXXXXX.megapbx.ru) и токен авторизации.'
    });
  }
  if (!isSafeWcgpHost(domain)) {
    return res.status(400).json({
      success: false,
      error: 'Некорректный домен ВАТС: укажите публичное доменное имя АТС (например: vatsXXXXX.megapbx.ru).'
    });
  }

  try {
    const { accounts, endpointUsed, methodUsed, diagnostics } = await getWcgpAccounts(domain, token);
    const count = accounts.length;
    const msg = count > 0
      ? `Связь с ВАТС Мегафон установлена (${endpointUsed}, ${methodUsed}). Загружено сотрудников: ${count}.`
      : `Связь с ВАТС Мегафон установлена (${endpointUsed}, ${methodUsed}), но АТС вернула 0 сотрудников. Убедитесь, что в личном кабинете ВАТС заведены пользователи и токен имеет права доступа.`;

    appendLog(
      count > 0 ? 'success' : 'warning',
      'megafon',
      `[ВАТС REST] ${msg}`
    );

    return res.json({
      success: true,
      domain,
      accounts,
      count,
      endpointUsed,
      methodUsed,
      diagnostics,
      message: msg
    });
  } catch (err: any) {
    const msg = err.message || String(err);
    const isTimeout = msg.toLowerCase().includes('таймаут') || msg.toLowerCase().includes('timeout') || msg.toLowerCase().includes('econnrefused') || msg.toLowerCase().includes('etimedout');
    const tip = isTimeout
      ? 'Сервер ВАТС Мегафон (megapbx.ru) не ответил на прямой запрос из текущего окружения: шлюз Мегафона фильтрует входящий трафик по GeoIP (разрешает подключения только с IP-адресов РФ). Входящие вебхуки от ВАТС на /crm_integration.php при этом принимаются штатно. На боевом сервере в РФ (Timeweb Cloud) оба направления работают без ограничений.'
      : undefined;

    appendLog('error', 'megafon', `[ВАТС REST] Ошибка проверки связи: ${msg}`);
    return res.status(500).json({
      success: false,
      error: msg,
      tip
    });
  }
});

app.post('/api/megafon/rest/groups', requireRole(['admin', 'manager']), async (req, res) => {
  const db = readDb();
  const authCtx = getMegafonAuthContext(db);
  const domain = String(req.body?.domain || authCtx.restDomain || '').trim();
  const token = String(req.body?.token || authCtx.restToken || '').trim();

  if (!domain || !token || !isSafeWcgpHost(domain)) {
    return res.status(400).json({ success: false, error: 'Укажите корректный домен ВАТС и токен авторизации.' });
  }

  try {
    const groups = await getWcgpGroups(domain, token);
    return res.json({ success: true, groups });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/megafon/rest/make-call', requireRole(['admin', 'manager']), async (req, res) => {
  const db = readDb();
  const authCtx = getMegafonAuthContext(db);
  const domain = String(req.body?.domain || authCtx.restDomain || '').trim();
  const token = String(req.body?.token || authCtx.restToken || '').trim();
  const user = req.body?.user;
  const phone = req.body?.phone;

  if (!domain || !token || !isSafeWcgpHost(domain)) {
    return res.status(400).json({ success: false, error: 'Укажите корректный домен ВАТС и токен авторизации.' });
  }
  if (!user || !phone) {
    return res.status(400).json({ success: false, error: 'Параметры user и phone обязательны' });
  }

  try {
    const result = await makeWcgpCall(domain, token, user, phone);
    if (result.success) {
      appendLog('info', 'megafon', `[ВАТС REST] Инициирован звонок от ${user} на ${phone} (callId: ${result.callId})`);
    }
    return res.json(result);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/megafon/rest/fetch-history', requireRole(['admin', 'manager']), async (req, res) => {
  const db = readDb();
  const authCtx = getMegafonAuthContext(db);
  const requestedDomain = String(req.body?.domain || authCtx.restDomain || '').trim();
  const domain = normalizeWcgpDomain(requestedDomain);
  const token = String(req.body?.token || authCtx.restToken || '').trim();
  const period = req.body?.period || db.config.megafon?.restPollingPeriod || 'today';
  const type = req.body?.type || 'all';

  if (!domain || !token || !isSafeWcgpHost(domain)) {
    return res.status(400).json({ success: false, error: 'Укажите корректный домен ВАТС и токен авторизации.' });
  }

  // Prevent importing history from a different salon's VATS domain when this salon already has a configured MEGAFON_REST_DOMAIN
  if (authCtx.restDomain && domain.toLowerCase() !== authCtx.restDomain.toLowerCase()) {
    appendLog(
      'warning',
      'megafon',
      `[ВАТС REST] Заблокирована попытка выгрузить историю из чужого домена "${domain}" (текущий домен салона: "${authCtx.restDomain}").`
    );
    return res.status(403).json({
      success: false,
      error: `Домен ВАТС (${domain}) не совпадает с настроенным доменом этого салона (${authCtx.restDomain}). Сначала сохраните настройки ВАТС этого салона.`,
    });
  }

  appendLog('info', 'megafon', `[ВАТС REST] Ручной запрос истории звонков за период "${period}" (домен: ${domain})...`);

  try {
    const { calls: rows, endpointUsed, methodUsed, rawPreview } = await getWcgpHistory(domain, token, { period, type });
    let importedCount = 0;

    for (const row of rows) {
      const isAnswered = row.type !== 'missed' && row.duration > 0;
      const cleanClient = row.client ? row.client.replace(/\D/g, '') : '';
      const lastSix = cleanClient.length >= 6 ? cleanClient.slice(-6) : (cleanClient || (row.client ? row.client.slice(-6) : ''));
      const extCall: any = {
        call_id: row.uid.startsWith('megafon-') ? row.uid : `megafon-real-${row.uid}`,
        timestamp: row.start,
        duration_seconds: row.duration,
        is_answered: isAnswered,
        type: row.type === 'out' ? 'outgoing' : 'incoming',
        client_phone: row.client,
        full_phone: row.client,
        client_name: lastSix ? `Клиент (${lastSix})` : 'Клиент',
        operator_name: row.account || 'Администратор',
        record_play_uri: normalizeWcgpRecordUrl(row.record, domain),
        vats_domain: domain,
        status: isAnswered ? 'запись готова' : 'пропущен'
      };
      const imported = await importCallRecord(extCall);
      if (imported) importedCount++;
    }

    const updatedDb = readDb();
    await syncConsentsFromCalls(updatedDb.calls);
    writeDb(updatedDb);

    const logMsg = rows.length > 0
      ? `[ВАТС REST] Выгрузка истории успешна (${endpointUsed}, ${methodUsed}): найдено ${rows.length}, импортировано новых ${importedCount}.`
      : `[ВАТС REST] Выгрузка истории завершена (${endpointUsed}, ${methodUsed}): найдено 0 звонков за период "${period}". (Сырой ответ: ${rawPreview || 'пусто'}).`;

    appendLog(rows.length > 0 ? 'success' : 'info', 'megafon', logMsg);
    return res.json({
      success: true,
      found: rows.length,
      importedCount,
      endpointUsed,
      methodUsed,
      period,
      message: rows.length > 0
        ? `Выгрузка завершена (${endpointUsed}). Найдено звонков: ${rows.length}, импортировано новых: ${importedCount}.`
        : `АТС ответила (${endpointUsed}), но за период "${period}" звонков не найдено. Попробуйте выбрать период «Текущая неделя» или «Текущий месяц».`
    });
  } catch (err: any) {
    appendLog('error', 'megafon', `[ВАТС REST] Ошибка выгрузки истории: ${err.message || err}`);
    return res.status(500).json({ success: false, error: err.message || 'Ошибка выгрузки истории' });
  }
});

app.post('/api/calls/fetch-poll', handleAtsPoll);
app.post('/api/calls/poll-now', handleAtsPoll);

// 1. GET ALL CALLS (with 152-ФЗ Role Masking & Consent mapping)
function resolveCallBookingStatus(call: any): string {
  const explicit = call.booking_status || call.key_facts?.booking_status;
  if (explicit) return explicit;
  const outcome = (call.key_facts?.call_outcome || '').toLowerCase();
  const summary = (call.summary || '').toLowerCase();
  if (outcome === 'автоответчик' || outcome === 'не состоялся') {
    return 'не применимо';
  }
  if (
    outcome === 'отказ' ||
    outcome === 'отмена' ||
    summary.includes('запись не состоялась') ||
    summary.includes('отказ') ||
    summary.includes('не будет в городе')
  ) {
    return 'отказ';
  }
  if (
    outcome === 'запись' ||
    summary.includes('запись подтверждена') ||
    summary.includes('запись успешно подтверждена')
  ) {
    return 'согласие';
  }
  return 'консультация';
}

function repairCallCopyIfNeeded(callCopy: any, salonName: string): boolean {
  let changed = false;

  if (
    callCopy.source !== 'hall' &&
    callCopy.role_source !== 'channels' &&
    callCopy.role_source !== 'device' &&
    callCopy.transcript &&
    typeof callCopy.transcript === 'string' &&
    !/^ошибка:|аудиозапись.*не содержит|стенограмма ожидает|запись разговора и стенограмма отсутствуют/i.test(callCopy.transcript.trim())
  ) {
    const cleaned = refineTranscriptRoles(fixDuplicatedTranscript(callCopy.transcript));
    if (cleaned !== callCopy.transcript) {
      callCopy.transcript = cleaned;
      changed = true;
    }
  }

  const rawSummary = String(callCopy.summary || '');
  if (
    !callCopy.transcript ||
    callCopy.status !== 'completed' ||
    callCopy.booking_status === 'не применимо' ||
    callCopy.key_facts?.call_outcome === 'не состоялся' ||
    /^анализ звонка заблокирован|^звонок не состоялся|^разговор не состоялся|^аудиозапись звонка доступна/i.test(rawSummary.trim())
  ) {
    return changed;
  }

  const visitDateContext =
    callCopy.structured_summary?.offered_date_time ||
    callCopy.key_facts?.structured_summary?.offered_date_time ||
    callCopy.key_facts?.offered_date_time ||
    callCopy.key_facts?.date ||
    null;

  // Если резюме уже получено из валидного JSON модели (прошло parseGigaChatJson / Pass 2),
  // НЕ перезаписываем его шаблонными текстами buildContextGroundedSummary / extractStructuredCallSummary.
  // Но согласованность operator_score === evaluation.overall_score и удаление неактуальной ошибки
  // «напоминание накануне» для звонков в день визита или позже применяем всегда.
  const hasTrustedModelSummary = Boolean(
    (callCopy.summary_source === 'model' || callCopy.verification_report) &&
      rawSummary.trim().length > 0 &&
      (callCopy.structured_summary || callCopy.key_facts?.structured_summary)
  );
  if (hasTrustedModelSummary) {
    if (!callCopy.structured_summary && callCopy.key_facts?.structured_summary) {
      callCopy.structured_summary = callCopy.key_facts.structured_summary;
      changed = true;
    }
    const trustedEval = callCopy.evaluation || callCopy.key_facts?.evaluation;
    if (trustedEval && trustedEval.overall_score !== null && trustedEval.overall_score !== undefined && !isNaN(trustedEval.overall_score)) {
      if (callCopy.operator_score !== trustedEval.overall_score) {
        callCopy.operator_score = trustedEval.overall_score;
        changed = true;
      }
    }
    const trustedCriteria = Array.isArray(trustedEval?.criteria)
      ? trustedEval.criteria
      : Array.isArray(callCopy.criteria_scores)
      ? callCopy.criteria_scores
      : [];
    const curMistakes = Array.isArray(callCopy.operator_mistakes) ? callCopy.operator_mistakes : [];
    const reconciledTrusted = reconcileMistakesWithCriteria(
      curMistakes,
      trustedCriteria,
      callCopy.timestamp,
      visitDateContext,
      callCopy.transcript
    );
    if (JSON.stringify(curMistakes) !== JSON.stringify(reconciledTrusted.mistakes)) {
      callCopy.operator_mistakes = reconciledTrusted.mistakes;
      if (callCopy.summary) {
        const replacementLine =
          reconciledTrusted.mistakes.length > 0
            ? reconciledTrusted.mistakes.join('; ')
            : 'не выявлены';
        if (/-\s*Ошибки и недочеты:/i.test(callCopy.summary)) {
          callCopy.summary = callCopy.summary.replace(
            /(-\s*Ошибки и недочеты:\s*)[^\n]*/i,
            `$1${replacementLine}`
          );
        }
      }
      changed = true;
    }
    // Убираем устаревшие флаги «не найдена цитата для "согласие"/"запись"» на словарных полях booking_status / call_outcome
    if (callCopy.verification_report && Array.isArray(callCopy.verification_report.flags)) {
      const fieldByKey = new Map<string, any>();
      (callCopy.verification_report.fields || []).forEach((f: any) => {
        if (f?.field) fieldByKey.set(String(f.field).trim(), f);
      });
      const isSpuriousStatusFlag = (flag: string) => {
        if (flag !== 'booking_status' && flag !== 'call_outcome') return false;
        const rec = fieldByKey.get(flag);
        return !rec || rec.verdict !== 'contradicts';
      };
      const cleanedReportFlags = callCopy.verification_report.flags.filter((fl: string) => !isSpuriousStatusFlag(fl));
      if (cleanedReportFlags.length !== callCopy.verification_report.flags.length) {
        callCopy.verification_report.flags = cleanedReportFlags;
        if (Array.isArray(callCopy.verification_flags)) {
          callCopy.verification_flags = callCopy.verification_flags.filter((fl: string) => !isSpuriousStatusFlag(fl));
        }
        changed = true;
      }
    }
    return changed;
  }

  const ctx = classifyCallContext(callCopy.transcript || '', rawSummary);
  if (ctx.category === 'not_happened') {
    return changed;
  }

  if (ctx.isUnavailableServiceRefusal || ctx.isDeclined) {
    if (callCopy.booking_status !== 'отказ') {
      callCopy.booking_status = 'отказ';
      if (!callCopy.key_facts) callCopy.key_facts = {};
      callCopy.key_facts.booking_status = 'отказ';
      callCopy.key_facts.call_outcome = 'отказ';
      changed = true;
    }
  } else if (ctx.isNonClient || ctx.isLateWarning) {
    if (callCopy.booking_status === 'согласие') {
      callCopy.booking_status = 'консультация';
      if (!callCopy.key_facts) callCopy.key_facts = {};
      callCopy.key_facts.booking_status = 'консультация';
      callCopy.key_facts.call_outcome = 'консультация';
      changed = true;
    }
  } else if (ctx.isConfirmedBooking && callCopy.booking_status !== 'согласие') {
    callCopy.booking_status = 'согласие';
    if (!callCopy.key_facts) callCopy.key_facts = {};
    callCopy.key_facts.booking_status = 'согласие';
    callCopy.key_facts.call_outcome = 'запись';
    changed = true;
  }

  const evalObj = extractCallEvaluation(
    callCopy.transcript || '',
    rawSummary,
    callCopy.evaluation || callCopy.key_facts?.evaluation || null,
    callCopy.operator_score,
    callCopy.operator_mistakes,
    Array.isArray(callCopy.recommendations) ? callCopy.recommendations : [callCopy.recommendations].filter(Boolean) as string[],
    salonName
  );

  if (JSON.stringify(callCopy.evaluation || null) !== JSON.stringify(evalObj)) {
    callCopy.evaluation = evalObj;
    callCopy.criteria_scores = evalObj.criteria;
    if (!callCopy.key_facts) callCopy.key_facts = {};
    callCopy.key_facts.evaluation = evalObj;
    callCopy.key_facts.criteria_scores = evalObj.criteria;
    changed = true;
  }

  if (evalObj.overall_score !== null && !isNaN(evalObj.overall_score)) {
    const targetScore = evalObj.overall_score;
    if (callCopy.operator_score !== targetScore) {
      callCopy.operator_score = targetScore;
      changed = true;
    }
  }

  const rawMistakes = Array.isArray(callCopy.operator_mistakes) ? callCopy.operator_mistakes : [];
  const rawAdvice = Array.isArray(callCopy.recommendations)
    ? callCopy.recommendations
    : [callCopy.recommendations].filter(Boolean) as string[];
  const isModelCallCopy = Boolean(
    callCopy.mistakes_source === 'model' ||
      callCopy.mistakes_source === 'модель → fallback' ||
      callCopy.summary_source === 'model' ||
      callCopy.feedback_source === 'model' ||
      callCopy.verification_report
  );
  if (!isModelCallCopy) {
    const harmonized = harmonizeMistakesAndEvaluation(
      rawMistakes,
      rawAdvice,
      evalObj,
      callCopy.transcript,
      callCopy.timestamp,
      visitDateContext
    );

    if (JSON.stringify(rawMistakes) !== JSON.stringify(harmonized.mistakes)) {
      callCopy.operator_mistakes = harmonized.mistakes;
      changed = true;
    }
    if (JSON.stringify(rawAdvice) !== JSON.stringify(harmonized.advice)) {
      callCopy.recommendations = harmonized.advice;
      changed = true;
    }
  } else {
    const reconciled = reconcileMistakesWithCriteria(
      rawMistakes,
      evalObj.criteria,
      callCopy.timestamp,
      visitDateContext,
      callCopy.transcript
    );
    if (JSON.stringify(rawMistakes) !== JSON.stringify(reconciled.mistakes)) {
      callCopy.operator_mistakes = reconciled.mistakes;
      if (callCopy.summary && /-\s*Ошибки и недочеты:/i.test(callCopy.summary)) {
        callCopy.summary = callCopy.summary.replace(
          /(-\s*Ошибки и недочеты:\s*)[^\n]*/i,
          `$1${reconciled.mistakes.length > 0 ? reconciled.mistakes.join('; ') : 'не выявлены'}`
        );
      }
      changed = true;
    }
  }

  const prevStructJson = JSON.stringify(callCopy.structured_summary || null);
  const existingSteps = Array.isArray(callCopy.structured_summary?.manager_next_steps)
    ? callCopy.structured_summary.manager_next_steps.join(' ').toLowerCase()
    : '';
  const hasBadStructuredSteps =
    (ctx.isNonClient || ctx.isLateWarning || ctx.isUnavailableServiceRefusal || ctx.isDeclined || ctx.isConfirmedBooking) &&
    (existingSteps.includes('консультац') || existingSteps.includes('прайс-лист') || existingSteps.includes('онлайн-запись'));
  const bookedStatusStr = String(callCopy.structured_summary?.booking_status_text || '');
  const hasBadBookedText =
    (!ctx.isConfirmedBooking && !ctx.isRescheduleOrCheck && /запись оформлена|записан/i.test(bookedStatusStr)) ||
    (ctx.isConfirmedBooking && /не оформлял|не состоял|консультац/i.test(bookedStatusStr));

  const yclientsMasters = getPersistedYclientsMasterNames();
  const transcriptEssence = extractEssenceDetails(callCopy.transcript || '', undefined, salonName, yclientsMasters);
  const hasEssenceMismatch = Boolean(
    (transcriptEssence.date && callCopy.key_facts?.date && transcriptEssence.date.toLowerCase() !== String(callCopy.key_facts.date).toLowerCase() && ctx.isConfirmedBooking) ||
    (transcriptEssence.service && callCopy.key_facts?.service && /(?:необходимо|нужно)\s+будет\s+только/iu.test(callCopy.transcript || '') && transcriptEssence.service.toLowerCase() !== String(callCopy.key_facts.service).toLowerCase())
  );

  const isLegacyCannedRetelling = /Клиент обратился в салон красоты по вопросам обслуживания и записи\.\s*Администратор предоставил подробную консультацию по графику/i.test(rawSummary);
  const isTruncatedSnippetRetelling =
    /«[^»]{60,}»/.test(rawSummary) ||
    /\(\s*«[^»]{25,}»\s*\)/.test(rawSummary);
  const isContradictorySummary =
    (!ctx.isConfirmedBooking && !ctx.isRescheduleOrCheck && /администратор согласовал запись|запись успешно подтверждена/i.test(rawSummary)) ||
    (ctx.isConfirmedBooking && /не оформлял|не состоял|без фиксации записи/i.test(rawSummary));

  const needsSummaryFormat = Boolean(
    rawSummary && (
      changed ||
      hasEssenceMismatch ||
      isLegacyCannedRetelling ||
      isTruncatedSnippetRetelling ||
      isContradictorySummary ||
      hasBadStructuredSteps ||
      hasBadBookedText ||
      !/пересказ диалога|краткий пересказ/i.test(rawSummary) ||
      /мастер\s*[—–:\-]\s*Студио|к мастеру Студио|Меня\s+Вот|Записались/i.test(rawSummary) ||
      (yclientsMasters.length > 0 && !matchMasterToYclientsList(callCopy.key_facts?.master, yclientsMasters) && Boolean(transcriptEssence.master)) ||
      (/дата\s*[—–:\-]\s*не указан/i.test(rawSummary) && /\d{1,2}\s+(?:января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)|сегодня|завтра|суббот|воскресень/iu.test(callCopy.transcript)) ||
      (/время\s*[—–:\-]\s*не указан/i.test(rawSummary) && /\b\d{1,2}\s+[0-5]\d|\b\d{1,2}:[0-5]\d/i.test(callCopy.transcript))
    )
  );

  if (needsSummaryFormat || !callCopy.structured_summary || !callCopy.key_facts?.structured_summary || hasBadStructuredSteps || hasBadBookedText || hasEssenceMismatch) {
    const validatedMaster = matchMasterToYclientsList(callCopy.key_facts?.master, yclientsMasters);
    const formatted = formatSummaryWithEssence(
      rawSummary,
      callCopy.transcript || '',
      {
        service: hasEssenceMismatch ? null : (callCopy.key_facts?.service || null),
        date: hasEssenceMismatch ? null : (callCopy.key_facts?.date || null),
        time: hasEssenceMismatch ? null : (callCopy.key_facts?.time || null),
        master: validatedMaster,
      },
      salonName,
      callCopy.operator_score,
      callCopy.operator_mistakes,
      callCopy.recommendations,
      callCopy.operator_comment,
      evalObj,
      callCopy.timestamp,
      yclientsMasters
    );

    if (formatted.formattedSummary && formatted.formattedSummary !== callCopy.summary) {
      callCopy.summary = formatted.formattedSummary;
      changed = true;
    }

    if (JSON.stringify(formatted.structuredSummary) !== prevStructJson) {
      callCopy.structured_summary = formatted.structuredSummary;
      if (!callCopy.key_facts) callCopy.key_facts = {};
      callCopy.key_facts.structured_summary = formatted.structuredSummary;
      callCopy.key_facts.call_purpose = formatted.structuredSummary.call_purpose;
      callCopy.key_facts.requested_service = formatted.structuredSummary.requested_service;
      callCopy.key_facts.offered_master = formatted.structuredSummary.offered_master;
      callCopy.key_facts.offered_price = formatted.structuredSummary.offered_price;
      callCopy.key_facts.offered_date_time = formatted.structuredSummary.offered_date_time;
      callCopy.key_facts.is_booked_text = formatted.structuredSummary.booking_status_text;
      callCopy.key_facts.unbooked_reason = formatted.structuredSummary.unbooked_reason;
      callCopy.key_facts.manager_next_steps = formatted.structuredSummary.manager_next_steps;
      changed = true;
    }

    if (formatted.essence.date && (!callCopy.key_facts?.date || String(callCopy.key_facts.date).includes('не указан') || hasEssenceMismatch)) {
      if (!callCopy.key_facts) callCopy.key_facts = {};
      callCopy.key_facts.date = formatted.essence.date;
      changed = true;
    }
    if (formatted.essence.time && (!callCopy.key_facts?.time || String(callCopy.key_facts.time).includes('не указан') || hasEssenceMismatch)) {
      if (!callCopy.key_facts) callCopy.key_facts = {};
      callCopy.key_facts.time = formatted.essence.time;
      changed = true;
    }
    if (formatted.essence.master !== (callCopy.key_facts?.master || null)) {
      if (!callCopy.key_facts) callCopy.key_facts = {};
      callCopy.key_facts.master = formatted.essence.master;
      changed = true;
    }
    if (formatted.essence.service && (!callCopy.key_facts?.service || String(callCopy.key_facts.service).includes('не указан') || hasEssenceMismatch)) {
      if (!callCopy.key_facts) callCopy.key_facts = {};
      callCopy.key_facts.service = formatted.essence.service;
      changed = true;
    }
  }

  return changed;
}

app.get('/api/calls', (req, res) => {
  const currentUser = getCurrentUser(req);
  if (!currentUser) {
    return res.status(401).json({
      error: 'Требуется авторизация для доступа к списку звонков',
    });
  }

  const db = readDb();
  const userRole = currentUser.role;
  const salonName = getEffectiveSalonName(db.config);
  const baseIsolationCtx = getSalonIsolationContext(db);
  const salonAuth = resolveAuthorizedSalonId({
    userSalonId: currentUser.salon_id,
    requestedSalonId: extractRequestedSalonId(req),
    instanceSalonId: baseIsolationCtx.salonId,
  });

  if (!salonAuth.allowed) {
    appendLog(
      'warning',
      'security',
      `[Изоляция салона] Пользователю ${currentUser.username} (salon_id="${salonAuth.effectiveSalonId}") отказано в запросе /api/calls с чужим salon_id="${salonAuth.requestedSalonId}"`
    );
    return res.status(salonAuth.httpStatus || 403).json({
      error: salonAuth.error || 'Доступ к звонкам другого салона запрещён',
    });
  }

  const isolationCtx: SalonIsolationContext = {
    ...baseIsolationCtx,
    salonId: salonAuth.effectiveSalonId,
  };

  const rawDateRange = typeof req.query?.date_range === 'string' ? req.query.date_range : '';
  const salonTimeZone = resolveReportTimeZone();
  const parsedDateRange = parseCallDateRange(rawDateRange, salonTimeZone);
  if (!parsedDateRange.valid) {
    return res.status(400).json({
      error: parsedDateRange.error || 'Некорректный параметр date_range',
    });
  }

  const rawCalls = filterCallsByDateRange(
    deduplicateCalls(db.calls || []).filter(
      (c: any) => validateCallBelongsToSalon(c, isolationCtx).belongs
    ),
    parsedDateRange,
    salonTimeZone
  );

  const mappedCalls = rawCalls.map((c: any) => {
    const rawPhone = c.client_phone || c.full_phone || '';
    const masked = c.client_phone_masked || maskPhone(rawPhone);
    const consent = getConsentForPhone(rawPhone);
    const bookingStatus = resolveCallBookingStatus(c);

    const callCopy: any = {
      ...c,
      salon_id: normalizeSalonId(c.salon_id) || salonAuth.effectiveSalonId,
      key_facts: c.key_facts ? { ...c.key_facts } : undefined,
      booking_status: bookingStatus,
      client_phone_masked: masked,
      consent_status: consent?.status || (c.status === 'missed' ? 'not_applicable' : 'active'),
      consent_purposes: consent?.purposes || ['quality_control', 'training']
    };

    repairCallCopyIfNeeded(callCopy, salonName);

    // Role-based data access (RBAC & 152-ФЗ):
    if (userRole === 'viewer') {
      delete callCopy.transcript;
      delete callCopy.client_phone;
      delete callCopy.full_phone;
      delete callCopy.audio_url;
    } else if (userRole === 'manager' || userRole === 'operator') {
      // Mask full phone number for operators and managers per 152-ФЗ
      delete callCopy.full_phone;
      callCopy.client_phone = masked;
    }

    return callCopy;
  });

  res.json(mappedCalls);
});

// 1.5. EXPORT CALLS TABLE / FILTERED SELECTION TO PDF (Сводный реестр для управляющего)
const handleCallsTablePdfExport = (req: express.Request, res: express.Response) => {
  const db = readDb();
  const currentUser = getCurrentUser(req);
  const userRole = currentUser?.role || null;
  const salonName = getEffectiveSalonName(db.config);

  const rawIds = req.body?.call_ids || (typeof req.query?.call_ids === 'string' ? req.query.call_ids.split(',') : null);
  const filterTitle = req.body?.filterTitle || (req.query?.filterTitle as string) || '';

  const baseIsolationCtx = getSalonIsolationContext(db);
  const salonAuth = resolveAuthorizedSalonId({
    userSalonId: currentUser?.salon_id,
    requestedSalonId: extractRequestedSalonId(req),
    instanceSalonId: baseIsolationCtx.salonId,
  });
  if (!salonAuth.allowed) {
    return res.status(salonAuth.httpStatus || 403).json({
      error: salonAuth.error || 'Доступ к экспорту звонков другого салона запрещён',
    });
  }

  const isolationCtx: SalonIsolationContext = {
    ...baseIsolationCtx,
    salonId: salonAuth.effectiveSalonId,
  };
  const rawDateRange =
    (typeof req.body?.date_range === 'string' ? req.body.date_range : '') ||
    (typeof req.query?.date_range === 'string' ? req.query.date_range : '');
  const salonTimeZone = resolveReportTimeZone();
  const parsedDateRange = parseCallDateRange(rawDateRange, salonTimeZone);
  if (!parsedDateRange.valid) {
    return res.status(400).json({
      error: parsedDateRange.error || 'Некорректный параметр date_range',
    });
  }

  let callsToExport = filterCallsByDateRange(
    (db.calls || []).filter(
      (c: any) => validateCallBelongsToSalon(c, isolationCtx).belongs
    ),
    parsedDateRange,
    salonTimeZone
  );
  if (Array.isArray(rawIds) && rawIds.length > 0) {
    const idSet = new Set(rawIds.map((id: any) => String(id).trim()));
    callsToExport = callsToExport.filter((c: any) => idSet.has(c.call_id));
  }
  callsToExport = deduplicateCalls(callsToExport);

  // 152-ФЗ обработка и определение статусов записи для отчета
  const sanitizedCalls = callsToExport.map((call: any) => {
    const rawPhone = call.client_phone || call.full_phone || '';
    const masked = call.client_phone_masked || maskPhone(rawPhone);
    const bookingStatus = resolveCallBookingStatus(call);

    return {
      ...call,
      salon_id: normalizeSalonId(call.salon_id) || salonAuth.effectiveSalonId,
      booking_status: bookingStatus,
      client_phone_masked: masked,
    };
  });

  try {
    const doc = generateCallsTablePdf(sanitizedCalls, userRole, salonName, filterTitle);
    const safeSalonFile = salonName.replace(/[^a-zA-Zа-яА-Я0-9_-]/g, '_');
    const dateStr = new Date().toISOString().slice(0, 10);
    const filename = `Reestr_Zvonkov_${safeSalonFile}_${dateStr}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);

    doc.pipe(res);
    doc.end();
  } catch (error: any) {
    console.error('Ошибка при генерации PDF реестра звонков:', error);
    res.status(500).json({ error: `Ошибка формирования PDF: ${error.message || error}` });
  }
};

app.get('/api/calls/export-table-pdf', handleCallsTablePdfExport);
app.post('/api/calls/export-table-pdf', handleCallsTablePdfExport);
app.get('/api/calls/export/table-pdf', handleCallsTablePdfExport);
app.post('/api/calls/export/table-pdf', handleCallsTablePdfExport);

// 1.6. EXPORT CALLS TABLE / FILTERED SELECTION TO CSV (Excel / 152-ФЗ)
const handleCallsTableCsvExport = (req: express.Request, res: express.Response) => {
  const db = readDb();
  const currentUser = getCurrentUser(req);
  const userRole = currentUser?.role || null;
  const salonName = getEffectiveSalonName(db.config);

  const rawIds = req.body?.call_ids || (typeof req.query?.call_ids === 'string' ? req.query.call_ids.split(',') : null);
  const filterTitle = req.body?.filterTitle || (req.query?.filterTitle as string) || '';

  const baseIsolationCtx = getSalonIsolationContext(db);
  const salonAuth = resolveAuthorizedSalonId({
    userSalonId: currentUser?.salon_id,
    requestedSalonId: extractRequestedSalonId(req),
    instanceSalonId: baseIsolationCtx.salonId,
  });
  if (!salonAuth.allowed) {
    return res.status(salonAuth.httpStatus || 403).json({
      error: salonAuth.error || 'Доступ к экспорту звонков другого салона запрещён',
    });
  }

  const isolationCtx: SalonIsolationContext = {
    ...baseIsolationCtx,
    salonId: salonAuth.effectiveSalonId,
  };
  const rawDateRange =
    (typeof req.body?.date_range === 'string' ? req.body.date_range : '') ||
    (typeof req.query?.date_range === 'string' ? req.query.date_range : '');
  const salonTimeZone = resolveReportTimeZone();
  const parsedDateRange = parseCallDateRange(rawDateRange, salonTimeZone);
  if (!parsedDateRange.valid) {
    return res.status(400).json({
      error: parsedDateRange.error || 'Некорректный параметр date_range',
    });
  }

  let callsToExport = filterCallsByDateRange(
    (db.calls || []).filter(
      (c: any) => validateCallBelongsToSalon(c, isolationCtx).belongs
    ),
    parsedDateRange,
    salonTimeZone
  );
  if (Array.isArray(rawIds) && rawIds.length > 0) {
    const idSet = new Set(rawIds.map((id: any) => String(id).trim()));
    callsToExport = callsToExport.filter((c: any) => idSet.has(c.call_id));
  }
  callsToExport = deduplicateCalls(callsToExport);

  // 152-ФЗ обработка
  const sanitizedCalls = callsToExport.map((call: any) => {
    const rawPhone = call.client_phone || call.full_phone || '';
    const masked = call.client_phone_masked || maskPhone(rawPhone);
    const bookingStatus = resolveCallBookingStatus(call);

    return {
      ...call,
      salon_id: normalizeSalonId(call.salon_id) || salonAuth.effectiveSalonId,
      booking_status: bookingStatus,
      client_phone_masked: masked,
    };
  });

  try {
    const csvContent = generateCallsTableCsv(sanitizedCalls, userRole, salonName, filterTitle);
    const safeSalonFile = salonName.replace(/[^a-zA-Zа-яА-Я0-9_-]/g, '_');
    const dateStr = new Date().toISOString().slice(0, 10);
    const filename = `Reestr_Zvonkov_${safeSalonFile}_${dateStr}.csv`;

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
    res.send(csvContent);
  } catch (error: any) {
    console.error('Ошибка при генерации CSV реестра звонков:', error);
    res.status(500).json({ error: `Ошибка формирования CSV: ${error.message || error}` });
  }
};

app.get('/api/calls/export-table-csv', handleCallsTableCsvExport);
app.post('/api/calls/export-table-csv', handleCallsTableCsvExport);
app.get('/api/calls/export/table-csv', handleCallsTableCsvExport);
app.post('/api/calls/export/table-csv', handleCallsTableCsvExport);

// 2. GET SINGLE CALL (with 152-ФЗ Role Masking & salon_id isolation)
app.get('/api/calls/:id', (req, res) => {
  const currentUser = getCurrentUser(req);
  if (!currentUser) {
    return res.status(401).json({ error: 'Требуется авторизация для доступа к звонку' });
  }

  const db = readDb();
  const userRole = currentUser.role;
  const baseIsolationCtx = getSalonIsolationContext(db);
  const salonAuth = resolveAuthorizedSalonId({
    userSalonId: currentUser.salon_id,
    requestedSalonId: extractRequestedSalonId(req),
    instanceSalonId: baseIsolationCtx.salonId,
  });
  if (!salonAuth.allowed) {
    return res.status(salonAuth.httpStatus || 403).json({
      error: salonAuth.error || 'Доступ к звонку другого салона запрещён',
    });
  }

  const isolationCtx: SalonIsolationContext = {
    ...baseIsolationCtx,
    salonId: salonAuth.effectiveSalonId,
  };
  const call = db.calls.find((c: any) => c.call_id === req.params.id);
  if (!call || !validateCallBelongsToSalon(call, isolationCtx).belongs) {
    return res.status(404).json({ error: 'Звонок не найден' });
  }

  const rawPhone = call.client_phone || call.full_phone || '';
  const masked = call.client_phone_masked || maskPhone(rawPhone);
  const consent = getConsentForPhone(rawPhone);
  const bookingStatus = resolveCallBookingStatus(call);

  const callCopy: any = {
    ...call,
    salon_id: normalizeSalonId(call.salon_id) || salonAuth.effectiveSalonId,
    key_facts: call.key_facts ? { ...call.key_facts } : undefined,
    booking_status: bookingStatus,
    client_phone_masked: masked,
    consent_status: consent?.status || (call.status === 'missed' ? 'not_applicable' : 'active'),
    consent_purposes: consent?.purposes || ['quality_control', 'training']
  };

  repairCallCopyIfNeeded(callCopy, getEffectiveSalonName(db.config));

  if (userRole === 'viewer') {
    delete callCopy.transcript;
    delete callCopy.client_phone;
    delete callCopy.full_phone;
    delete callCopy.audio_url;
  } else if (userRole === 'manager' || userRole === 'operator') {
    delete callCopy.full_phone;
    callCopy.client_phone = masked;
  }

  res.json(callCopy);
});

// 2.0005. DECRYPT & DOWNLOAD S3 ENCRYPTED AUDIO ORIGINAL (.enc, AES-256-GCM) — Strictly Admin/Manager only + SystemLogs/AccessLog audit
app.get('/api/calls/:id/audio-original', requireRole(['admin', 'manager']), async (req, res) => {
  try {
    const currentUser = getCurrentUser(req);
    if (!currentUser) {
      return res.status(401).json({ error: 'Требуется авторизация для доступа к аудиоархиву.' });
    }

    const db = readDb();
    const baseIsolationCtx = getSalonIsolationContext(db);
    const salonAuth = resolveAuthorizedSalonId({
      userSalonId: currentUser.salon_id,
      requestedSalonId: extractRequestedSalonId(req),
      instanceSalonId: baseIsolationCtx.salonId,
    });
    if (!salonAuth.allowed) {
      return res.status(salonAuth.httpStatus || 403).json({
        error: salonAuth.error || 'Доступ к аудиоархиву другого салона запрещён.',
      });
    }

    const isolationCtx: SalonIsolationContext = {
      ...baseIsolationCtx,
      salonId: salonAuth.effectiveSalonId,
    };
    const call: CallRecord | undefined = db.calls.find((c: any) => c.call_id === req.params.id);
    if (!call || !validateCallBelongsToSalon(call, isolationCtx).belongs) {
      return res.status(404).json({ error: 'Запись не найдена.' });
    }

    if (call.audio_deleted || call.audio_archive_deleted_at) {
      return res.status(410).json({
        error: 'Аудиооригинал удалён из S3 по истечении срока хранения TTL_AUDIO_DAYS (152-ФЗ).',
      });
    }

    const archiveKey =
      call.source === 'hall'
        ? call.hall_archive_s3_key
        : call.phone_archive_s3_key || call.pending_asr_s3_key;

    if (!archiveKey) {
      return res.status(404).json({
        error: 'Для данной записи отсутствует зашифрованный архив оригинала в S3.',
      });
    }

    const fallbackMime =
      call.original_filename?.toLowerCase().endsWith('.wav') || call.source === 'hall'
        ? 'audio/wav'
        : 'audio/mpeg';
    const decrypted = await downloadEncryptedAudioOriginalFromS3(archiveKey, fallbackMime);

    const ext = inferAudioExtensionFromMime(decrypted.mimeType || fallbackMime);
    const rawName = path.basename(
      decrypted.originalFilename || call.original_filename || `${call.call_id}.${ext}`
    );
    const safeDownloadName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_') || `${call.call_id}.${ext}`;
    const logModule = call.source === 'hall' ? 'hall' : 'megafon';

    appendLog(
      'info',
      logModule,
      `[S3 Decrypt Access] Пользователь ${currentUser.username} (${currentUser.role}) расшифровал оригинал ${call.source === 'hall' ? 'зальной записи' : 'звонка'} ${call.call_id}.`,
      `s3Key=${archiveKey}, encrypted=${decrypted.wasEncrypted}, IP=${req.ip || '127.0.0.1'}`
    );

    await logAccess(
      currentUser.username,
      'read',
      `Расшифровка аудиооригинала ${call.call_id} из S3`,
      req.ip || '127.0.0.1',
      {
        category: 'call',
        role: currentUser.role,
        userId: currentUser.id,
        details: `source=${call.source || 'phone'}, s3Key=${archiveKey}, sizeBytes=${decrypted.buffer.length}, encrypted=${decrypted.wasEncrypted}`,
      }
    );

    res.setHeader('Content-Type', decrypted.mimeType || fallbackMime);
    res.setHeader('Content-Length', String(decrypted.buffer.length));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${encodeURIComponent(safeDownloadName)}"`
    );
    return res.send(decrypted.buffer);
  } catch (err: any) {
    appendLog(
      'error',
      'system',
      `[S3 Decrypt Error] Ошибка расшифровки оригинала записи ${req.params.id}: ${err?.message || err}`
    );
    return res.status(500).json({ error: err?.message || 'Ошибка расшифровки аудиооригинала из S3.' });
  }
});

// 2.001. DELETE SINGLE CALL
app.delete('/api/calls/:id', (req, res) => {
  const actingUser = getCurrentUser(req);
  const userRole = actingUser?.role || null;
  if (userRole !== 'admin' && userRole !== 'manager') {
    return res.status(403).json({ error: 'Удаление записей звонков разрешено только администраторам и управляющим' });
  }

  const db = readDb();
  const baseIsolationCtx = getSalonIsolationContext(db);
  const salonAuth = resolveAuthorizedSalonId({
    userSalonId: actingUser?.salon_id,
    requestedSalonId: extractRequestedSalonId(req),
    instanceSalonId: baseIsolationCtx.salonId,
  });
  if (!salonAuth.allowed) {
    return res.status(salonAuth.httpStatus || 403).json({
      error: salonAuth.error || 'Удаление звонка другого салона запрещено',
    });
  }

  const isolationCtx: SalonIsolationContext = {
    ...baseIsolationCtx,
    salonId: salonAuth.effectiveSalonId,
  };
  const targetCall = db.calls.find((c: any) => c.call_id === req.params.id);
  if (!targetCall || !validateCallBelongsToSalon(targetCall, isolationCtx).belongs) {
    return res.status(404).json({ error: 'Звонок не найден' });
  }

  db.calls = db.calls.filter((c: any) => c.call_id !== req.params.id);

  if (Array.isArray(db.notifications)) {
    db.notifications = db.notifications.filter((n: any) => n.call_id !== req.params.id);
  }

  writeDb(db);
  appendLog('info', 'system', `Удалена запись звонка ${req.params.id} пользователем с ролью ${userRole}`);
  logAccess(
    actingUser?.name || 'Администратор',
    'delete',
    `Удалена запись звонка ${req.params.id}`,
    req.ip || '127.0.0.1',
    {
      category: 'delete',
      details: `Удалена аудиозапись и транскрипт звонка ${req.params.id}`,
      role: actingUser?.role || userRole || 'admin',
      userId: actingUser?.id,
    }
  ).catch(() => {});
  res.json({ success: true, call_id: req.params.id });
});

// 2.002. CLEAR ALL DEMO CALLS
app.post('/api/calls/clear-demo', (req, res) => {
  const userRole = getCurrentUserRole(req);
  if (userRole !== 'admin' && userRole !== 'manager') {
    return res.status(403).json({ error: 'Очистка демо-звонков разрешена только администраторам и управляющим' });
  }

  const db = readDb();
  const initialLength = db.calls.length;
  db.calls = db.calls.filter((c: any) => !c.is_demo && c.call_id !== 'megafon-call-89101' && c.call_id !== 'megafon-call-89102');
  const removedCount = initialLength - db.calls.length;

  writeDb(db);
  appendLog('info', 'system', `Очищены демонстрационные звонки (${removedCount} шт.)`);
  res.json({ success: true, removedCount });
});

// 2.01. TAG MANAGEMENT: ADD TAG TO CALL
app.post('/api/calls/:id/tags', (req, res) => {
  const db = readDb();
  const call = db.calls.find((c: any) => c.call_id === req.params.id);
  if (!call) {
    return res.status(404).json({ error: 'Звонок не найден' });
  }

  const { tag } = req.body;
  if (!tag || typeof tag !== 'string' || !tag.trim()) {
    return res.status(400).json({ error: 'Необходимо указать наименование тега' });
  }

  const cleanTag = tag.trim().slice(0, 40);
  if (!Array.isArray(call.tags)) {
    call.tags = [];
  }

  if (!call.tags.includes(cleanTag)) {
    call.tags.push(cleanTag);
    writeDb(db);
    appendLog('info', 'system', `Добавлен тег «${cleanTag}» к звонку ${call.call_id}`);
  }

  res.json({ success: true, tags: call.tags, call });
});

// 2.02. TAG MANAGEMENT: REMOVE TAG FROM CALL
app.delete('/api/calls/:id/tags/:tag', (req, res) => {
  const db = readDb();
  const call = db.calls.find((c: any) => c.call_id === req.params.id);
  if (!call) {
    return res.status(404).json({ error: 'Звонок не найден' });
  }

  const rawTag = decodeURIComponent(req.params.tag).trim();
  if (Array.isArray(call.tags)) {
    call.tags = call.tags.filter((t: string) => t !== rawTag);
    writeDb(db);
    appendLog('info', 'system', `Удален тег «${rawTag}» у звонка ${call.call_id}`);
  }

  res.json({ success: true, tags: call.tags || [], call });
});

// 2.03. TAG MANAGEMENT: BULK UPDATE TAGS
app.put('/api/calls/:id/tags', (req, res) => {
  const db = readDb();
  const call = db.calls.find((c: any) => c.call_id === req.params.id);
  if (!call) {
    return res.status(404).json({ error: 'Звонок не найден' });
  }

  const { tags } = req.body;
  if (!Array.isArray(tags)) {
    return res.status(400).json({ error: 'Поле tags должно быть массивом строк' });
  }

  call.tags = Array.from(new Set(tags.map((t: any) => String(t).trim().slice(0, 40)).filter(Boolean)));
  writeDb(db);
  appendLog('info', 'system', `Обновлен список тегов для звонка ${call.call_id}: [${call.tags.join(', ')}]`);

  res.json({ success: true, tags: call.tags, call });
});

// ==============================================================================
// 2.04. REAL-TIME TOAST NOTIFICATIONS & SSE STREAM (ADMIN & MANAGERS)
// ==============================================================================

// 1. SSE Stream for Real-time Notifications
app.get('/api/notifications/stream', (req, res) => {
  const userRole = getCurrentUserRole(req);
  if (userRole !== 'admin' && userRole !== 'manager') {
    return res.status(403).json({ error: 'Уведомления о завершении анализа доступны только администраторам и менеджерам' });
  }

  // Set SSE Headers
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });

  const clientId = `client-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  sseNotificationClients.set(clientId, { id: clientId, role: userRole, res });

  // Initial handshake and ping
  res.write(`: connected as ${userRole}\n\n`);

  // Heartbeat ping every 25 seconds to keep connection alive through any reverse proxy
  const pingInterval = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(pingInterval);
      sseNotificationClients.delete(clientId);
    }
  }, 25000);

  req.on('close', () => {
    clearInterval(pingInterval);
    sseNotificationClients.delete(clientId);
  });
});

// 2. Get Notifications List (Admin & Manager)
app.get('/api/notifications', (req, res) => {
  try {
    const userRole = getCurrentUserRole(req);
    if (userRole !== 'admin' && userRole !== 'manager') {
      return res.status(403).json({ error: 'Доступ разрешен только администраторам и менеджерам' });
    }
    const db = readDb();
    res.json(Array.isArray(db?.notifications) ? db.notifications : []);
  } catch (err: any) {
    console.warn('[Notifications] Ошибка получения списка уведомлений:', err?.message || err);
    res.json([]);
  }
});

// 3. Mark Single Notification as Read
app.post('/api/notifications/:id/read', (req, res) => {
  const userRole = getCurrentUserRole(req);
  if (userRole !== 'admin' && userRole !== 'manager') {
    return res.status(403).json({ error: 'Доступ разрешен только администраторам и менеджерам' });
  }
  const db = readDb();
  if (Array.isArray(db.notifications)) {
    const item = db.notifications.find((n: any) => n.id === req.params.id);
    if (item) {
      item.read = true;
      writeDb(db);
    }
  }
  res.json({ success: true });
});

// 4. Mark All Notifications as Read
app.post('/api/notifications/read-all', (req, res) => {
  const userRole = getCurrentUserRole(req);
  if (userRole !== 'admin' && userRole !== 'manager') {
    return res.status(403).json({ error: 'Доступ разрешен только администраторам и менеджерам' });
  }
  const db = readDb();
  if (Array.isArray(db.notifications)) {
    db.notifications.forEach((n: any) => { n.read = true; });
    writeDb(db);
  }
  res.json({ success: true });
});

// 5. Clear All Notifications
app.delete('/api/notifications/clear', (req, res) => {
  const userRole = getCurrentUserRole(req);
  if (userRole !== 'admin' && userRole !== 'manager') {
    return res.status(403).json({ error: 'Доступ разрешен только администраторам и менеджерам' });
  }
  const db = readDb();
  db.notifications = [];
  writeDb(db);
  res.json({ success: true });
});

// 6. Test Notification (for Administrators & Managers to verify sound & toast UI)
app.post('/api/notifications/test', (req, res) => {
  const userRole = getCurrentUserRole(req);
  if (userRole !== 'admin' && userRole !== 'manager') {
    return res.status(403).json({ error: 'Доступ разрешен только администраторам и менеджерам' });
  }
  const db = readDb();
  const sampleCall: CallRecord = db.calls.find((c: any) => c.status === 'completed') || {
    call_id: `test-call-${Date.now()}`,
    timestamp: new Date().toISOString(),
    duration_seconds: 135,
    model_used: 'GigaChat:Lite',
    client_name: 'Елена Васильева (тест)',
    client_phone_masked: '****005544',
    operator_name: 'Мария (администратор)',
    status: 'completed',
    summary: 'Тестовый звонок: клиент подтвердил запись на стрижку и окрашивание на 15:00.',
    booking_status: 'согласие',
    operator_score: 9,
    operator_comment: 'Отличная работа с клиентом, подтверждено время и стоимость услуги.',
    transcript: 'Тестовая стенограмма...',
    trigger_phrases: [],
    key_facts: {
      is_dispute: false,
      dispute_reason: null,
      promises: ['Отправить напоминание в WhatsApp'],
      tone_client: 'дружелюбный',
      tone_manager: 'дружелюбный',
      call_outcome: 'запись',
      booking_status: 'согласие'
    },
    recommendations: ['Поддерживать стандарты вежливого общения']
  };

  const notification = notifyCallAnalyzed(sampleCall);
  res.json({ success: true, notification });
});

// 2.05. INCOMING ATS WEBHOOK (/api/calls/webhook)
app.post('/api/calls/webhook', async (req, res) => {
  try {
    const payload = req.body || {};
    const db = readDb();

    // Verify token if configured
    const expectedToken = (db.config.megafon?.token || '').trim();
    const incomingToken = (req.headers['x-megafon-token'] || req.headers['authorization'] || req.headers['x-api-key'] || req.query.token || payload.token || '').toString().replace(/^Bearer\s+/i, '').trim();
    const userRole = getCurrentUserRole(req);

    // If request comes from authenticated admin/manager or has valid token, allow it
    const isRoleAuthorized = userRole === 'admin' || userRole === 'manager';
    if (!isRoleAuthorized && expectedToken && expectedToken !== 'megafon_ats_auth_token_example_123' && incomingToken !== expectedToken) {
      appendLog('warning', 'megafon', 'Отклонен входящий вебхук: неверный токен авторизации');
      return res.status(401).json({ error: 'Неверный токен авторизации вебхука' });
    }

    const isolationCtx = getSalonIsolationContext(db);
    const ownership = validateCallBelongsToSalon(
      {
        salon_id: payload.salon_id,
        vats_domain: payload.vats_domain || payload.domain,
        salon_scope: payload.salon_scope,
        audio_url: payload.audio_url || payload.record_play_uri || payload.link,
      },
      isolationCtx
    );
    if (!ownership.belongs) {
      appendLog(
        'warning',
        'megafon',
        `[Изоляция салона] Отклонён вебхук другого салона: источник "${ownership.detectedHost || 'unknown'}", ожидается "${ownership.expectedHost || 'unknown'}"`
      );
      return res.status(403).json({ error: 'Звонок отклонён: несовпадение salon_id или домена ВАТС' });
    }

    const resolvedSalonScope = normalizeSalonScope(isolationCtx.salonName) || undefined;
    const resolvedSalonId = isolationCtx.salonId || resolvedSalonScope || 'default';
    const resolvedVatsDomain =
      extractVatsHostFromUrl(payload.vats_domain || payload.domain) ||
      extractVatsHostFromUrl(payload.audio_url || payload.record_play_uri || payload.link) ||
      isolationCtx.restDomain ||
      undefined;

    const callId = payload.call_id || payload.id || `ats-${Date.now()}`;
    const clientPhone = payload.phone || payload.client_phone || payload.caller || '';
    const maskedPhone = maskPhone(clientPhone);
    const clientCleanDigits = clientPhone.replace(/\D/g, '');
    const clientSix = clientCleanDigits.length >= 6 ? clientCleanDigits.slice(-6) : (clientCleanDigits || (maskedPhone.length >= 6 ? maskedPhone.slice(-6) : maskedPhone));
    const clientName = payload.client_name || `Клиент (${clientSix || 'АТС'})`;
    const operatorName = payload.operator_name || payload.employee || 'Дежурный администратор';
    const duration = Number(payload.duration || payload.duration_seconds || 0);
    const status = payload.status === 'missed' || duration === 0 ? 'missed' : 'completed';
    const direction = determineCallDirection(payload, payload.transcript, payload.summary);

    const newCall: CallRecord = {
      call_id: callId,
      timestamp: payload.timestamp || new Date().toISOString(),
      duration_seconds: duration,
      model_used: db.config.activeModel || 'GigaChat:Ultra',
      transcript: payload.transcript || (status === 'missed' ? 'Звонок пропущен или сброшен до ответа' : 'Поступил звонок через АТС. Текст стенограммы...'),
      summary: payload.summary || (status === 'missed' ? (direction === 'incoming' ? 'Пропущенный входящий звонок через АТС' : 'Непринятый исходящий звонок через АТС') : 'Обращение клиента через телефонию АТС'),
      client_name: clientName,
      client_phone_masked: maskedPhone,
      full_phone: clientPhone,
      operator_name: operatorName,
      status: status,
      type: direction,
      is_answered: status !== 'missed',
      salon_id: resolvedSalonId,
      vats_domain: resolvedVatsDomain,
      salon_scope: resolvedSalonScope,
      booking_status: payload.booking_status || (status === 'missed' ? 'не применимо' : 'консультация'),
      operator_score: (status === 'missed' || duration === 0) ? null : (payload.operator_score !== undefined ? Number(payload.operator_score) : null),
      operator_comment: payload.operator_comment || (status === 'missed' ? 'Разговор не состоялся: зафиксирован пропущенный/неотвеченный вызов.' : 'Обработан оператором'),
      trigger_phrases: [],
      key_facts: {
        is_dispute: Boolean(payload.is_dispute),
        dispute_reason: payload.dispute_reason || null,
        promises: Array.isArray(payload.promises) ? payload.promises : [],
        tone_client: payload.tone_client || 'нейтральный',
        tone_manager: payload.tone_manager || 'спокойный',
        call_outcome: status === 'missed' ? 'перезвон' : (payload.booking_status === 'согласие' ? 'запись' : 'консультация'),
        booking_status: payload.booking_status || (status === 'missed' ? 'не применимо' : 'консультация'),
        client_issue: payload.client_issue || 'Входящий вызов АТС'
      },
      recommendations: status === 'missed' ? ['Перезвонить клиенту'] : ['Продолжить работу по скрипту'],
      tags: status === 'missed' ? ['Перезвонить'] : ['АТС']
    };

    if (payload.transcript && status !== 'missed' && payload.transcript.length > 50) {
      try {
        const gModel = (db.config.default_gigachat_model || 'GigaChat:Ultra') as GigaChatModel;
        const currentSalon = getEffectiveSalonName(db.config);
        const customPrompt = db.config?.customSystemPrompt || db.config?.credentials?.customSystemPrompt;
        const analysis = await analyzeWithRetry(payload.transcript, gModel, undefined, undefined, currentSalon, customPrompt, newCall.timestamp);
        if (analysis) {
          newCall.summary = analysis.transcript_summary || newCall.summary;
          newCall.booking_status = analysis.booking_status || newCall.booking_status;
          newCall.operator_score = analysis.operator_score !== null ? analysis.operator_score : newCall.operator_score;
          newCall.operator_mistakes = analysis.operator_mistakes || [];
          newCall.operator_comment = analysis.operator_comment || newCall.operator_comment;
          if (analysis.recommendations !== undefined) {
            newCall.recommendations = Array.isArray(analysis.recommendations)
              ? analysis.recommendations
              : (analysis.recommendations ? [analysis.recommendations] : []);
          }
          if (analysis.structured_summary) {
            newCall.structured_summary = analysis.structured_summary;
          }
          if (analysis.evaluation) {
            newCall.evaluation = analysis.evaluation;
            newCall.criteria_scores = analysis.evaluation.criteria;
          }
          if (analysis.key_facts) {
            newCall.key_facts = { ...newCall.key_facts, ...analysis.key_facts };
          }
          if (analysis.missed_opportunities) {
            newCall.missed_opportunities = analysis.missed_opportunities;
          }
          if (analysis.verification_report) {
            newCall.verification_report = analysis.verification_report;
          }
          if (analysis.verification_flags) {
            newCall.verification_flags = analysis.verification_flags;
          }
          if (analysis.summary_source) {
            newCall.summary_source = analysis.summary_source;
          }
          if (analysis.mistakes_source) {
            newCall.mistakes_source = analysis.mistakes_source;
          }
          if (analysis.feedback_source) {
            newCall.feedback_source = analysis.feedback_source;
          }
        }
      } catch (analysisErr: any) {
        console.warn('[Webhook AI Analysis Warning]', analysisErr.message);
      }
    }

    db.calls.unshift(newCall);
    writeDb(db);

    appendLog('success', 'megafon', `Принят входящий вебхук по звонку ${callId} (${clientName})`);

    // Trigger Toast Notification for Managers & Admins
    notifyCallAnalyzed(newCall);

    res.json({ success: true, call_id: callId, call: newCall });
  } catch (err: any) {
    appendLog('error', 'megafon', `Ошибка обработки вебхука: ${err.message}`);
    res.status(500).json({ error: 'Ошибка обработки вебхука', details: err.message });
  }
});

// 2.06. EXPORT CALL AUDIT REPORT TO PDF (Для управляющего салоном)
app.get('/api/calls/:id/export-pdf', (req, res) => {
  const db = readDb();
  const userRole = getCurrentUserRole(req);
  const call = db.calls.find((c: any) => c.call_id === req.params.id);
  if (!call) {
    return res.status(404).json({ error: 'Звонок не найден' });
  }

  const rawPhone = call.client_phone || call.full_phone || '';
  const masked = call.client_phone_masked || maskPhone(rawPhone);
  const bookingStatus = resolveCallBookingStatus(call);

  const callForReport: any = {
    ...call,
    booking_status: bookingStatus,
    client_phone_masked: masked,
  };

  try {
    const salonName = getEffectiveSalonName(db.config);
    const doc = generateCallAuditPdf(callForReport, userRole, salonName);
    const safeSalonFile = salonName.replace(/[^a-zA-Zа-яА-Я0-9_-]/g, '_');
    const filename = `Otchet_${safeSalonFile}_${call.call_id}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);

    doc.pipe(res);
    doc.end();
  } catch (error: any) {
    console.error('Ошибка при генерации PDF отчета:', error);
    res.status(500).json({ error: `Ошибка формирования PDF: ${error.message || error}` });
  }
});

function getAnonymizedPeriodCalls(db: any, startDate?: string, endDate?: string): CallRecord[] {
  let list: CallRecord[] = deduplicateCalls(Array.isArray(db.calls) ? db.calls : []);
  const sDate = typeof startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(startDate.trim()) ? startDate.trim() : '';
  const eDate = typeof endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(endDate.trim()) ? endDate.trim() : '';

  if (sDate || eDate) {
    list = list.filter((c: any) => {
      const d = typeof c.timestamp === 'string' ? c.timestamp.slice(0, 10) : '';
      if (!d) return false;
      if (sDate && d < sDate) return false;
      if (eDate && d > eDate) return false;
      return true;
    });
  }

  // Строгое обезличивание 152-ФЗ РФ: удаляем ФИО, полные номера телефонов и стенограммы
  return list.map((call: any) => {
    const rawPhone = call.client_phone || call.full_phone || '';
    const masked = maskPhone(rawPhone || call.client_phone_masked || '');
    const bookingStatus = resolveCallBookingStatus(call);
    const resolvedAdmin = resolveCallAdministratorName(call);
    return {
      ...call,
      operator_name: resolvedAdmin.name,
      spoken_operator_name: resolvedAdmin.identified ? resolvedAdmin.name : null,
      client_name: 'Обезличено (152-ФЗ)',
      client_phone: masked,
      full_phone: undefined,
      client_phone_masked: masked,
      booking_status: bookingStatus,
      transcript: '',
      summary: anonymizeTranscript(call.summary || ''),
      operator_comment: anonymizeTranscript(call.operator_comment || ''),
      operator_mistakes: Array.isArray(call.operator_mistakes)
        ? call.operator_mistakes.map((m: string) => anonymizeTranscript(String(m)))
        : [],
      recommendations: Array.isArray(call.recommendations)
        ? call.recommendations.map((r: string) => anonymizeTranscript(String(r)))
        : [],
      key_facts: call.key_facts
        ? {
            ...call.key_facts,
            client_issue: anonymizeTranscript(call.key_facts.client_issue || ''),
            dispute_reason: anonymizeTranscript(call.key_facts.dispute_reason || ''),
            service: anonymizeTranscript(call.key_facts.service || ''),
          }
        : call.key_facts,
    };
  });
}

// 2.065. EXPORT PERIOD STATS REPORT TO PDF (Только для администраторов, обезличенные данные по 152-ФЗ)
app.post('/api/reports/period-stats-pdf', async (req, res) => {
  const userRole = getCurrentUserRole(req);
  if (userRole !== 'admin') {
    return res.status(403).json({ error: 'Экспорт аналитического отчета доступен только администраторам' });
  }
  try {
    const body = req.body || {};
    if (!body.currentStats) {
      return res.status(400).json({ error: 'Не переданы данные статистики для формирования отчета' });
    }

    const db = readDb();
    const salonName = getEffectiveSalonName(db.config);
    const anonymizedCalls = getAnonymizedPeriodCalls(db, body.startDate, body.endDate);

    const reportData: PeriodStatsReportData = {
      ...body,
      userRole,
      anonymizedCalls: anonymizedCalls.map((c: any) => ({
        call_id: c.call_id,
        timestamp: c.timestamp,
        started_at: c.started_at,
        started_at_timezone: c.started_at_timezone,
        duration_seconds: c.duration_seconds || 0,
        type: c.type || 'incoming',
        operator_name: c.spoken_operator_name || c.operator_name || 'Не представился',
        client_masked: c.client_phone_masked || '****000000',
        booking_status: c.booking_status || 'консультация',
        service: c.key_facts?.service || '',
        operator_score: typeof c.operator_score === 'number' ? c.operator_score : null,
        is_dispute: Boolean(c.key_facts?.is_dispute),
      })),
    };

    const doc = generatePeriodStatsPdf(reportData, salonName);
    const sanitizedTitle = (reportData.periodTitle || 'period').replace(/[^a-zA-Zа-яА-Я0-9_-]/g, '_');
    const safeSalonFile = salonName.replace(/[^a-zA-Zа-яА-Я0-9_-]/g, '_');
    const filename = `Otchet_${safeSalonFile}_${sanitizedTitle}_152FZ.pdf`;

    await logAccess(
      getCurrentUser(req)?.name || 'Администратор',
      'export',
      `Экспорт обезличенного аналитического отчета в PDF (152-ФЗ, период: ${reportData.periodDates || 'все время'}, звонков: ${anonymizedCalls.length})`,
      req.ip || '127.0.0.1'
    );

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);

    doc.pipe(res);
    doc.end();
  } catch (error: any) {
    console.error('Ошибка при генерации PDF отчета за период:', error);
    res.status(500).json({ error: `Ошибка формирования PDF: ${error.message || error}` });
  }
});

// 2.066. EXPORT PERIOD STATS REPORT TO CSV (Только для администраторов, обезличенные данные по 152-ФЗ)
app.post('/api/reports/period-stats-csv', async (req, res) => {
  const userRole = getCurrentUserRole(req);
  if (userRole !== 'admin') {
    return res.status(403).json({ error: 'Экспорт аналитического отчета доступен только администраторам' });
  }
  try {
    const body = req.body || {};
    if (!body.currentStats) {
      return res.status(400).json({ error: 'Не переданы данные статистики для формирования отчета' });
    }

    const db = readDb();
    const salonName = getEffectiveSalonName(db.config);
    const anonymizedCalls = getAnonymizedPeriodCalls(db, body.startDate, body.endDate);

    const reportData: PeriodStatsReportData = {
      ...body,
      userRole,
    };

    const csvContent = generatePeriodStatsCsv(reportData, anonymizedCalls, salonName);
    const sanitizedTitle = (reportData.periodTitle || 'period').replace(/[^a-zA-Zа-яА-Я0-9_-]/g, '_');
    const safeSalonFile = salonName.replace(/[^a-zA-Zа-яА-Я0-9_-]/g, '_');
    const filename = `Otchet_${safeSalonFile}_${sanitizedTitle}_152FZ.csv`;

    await logAccess(
      getCurrentUser(req)?.name || 'Администратор',
      'export',
      `Экспорт обезличенного аналитического отчета в CSV (152-ФЗ, период: ${reportData.periodDates || 'все время'}, звонков: ${anonymizedCalls.length})`,
      req.ip || '127.0.0.1'
    );

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
    res.send(csvContent);
  } catch (error: any) {
    console.error('Ошибка при генерации CSV отчета за период:', error);
    res.status(500).json({ error: `Ошибка формирования CSV: ${error.message || error}` });
  }
});

// 2.06. EXPORT CALL AUDIT REPORT TO CSV (С учетом маскирования 152-ФЗ)
app.get('/api/calls/:id/export-csv', (req, res) => {
  const db = readDb();
  const userRole = getCurrentUserRole(req);
  const call = db.calls.find((c: any) => c.call_id === req.params.id);
  if (!call) {
    return res.status(404).json({ error: 'Звонок не найден' });
  }

  const rawPhone = call.client_phone || call.full_phone || '';
  const masked = call.client_phone_masked || maskPhone(rawPhone);
  const bookingStatus = resolveCallBookingStatus(call);

  const callForReport: any = {
    ...call,
    booking_status: bookingStatus,
    client_phone_masked: masked,
  };

  try {
    const salonName = getEffectiveSalonName(db.config);
    const csvContent = generateCallCsv(callForReport, userRole, salonName);
    const safeSalonFile = salonName.replace(/[^a-zA-Zа-яА-Я0-9_-]/g, '_');
    const filename = `Otchet_${safeSalonFile}_${call.call_id}.csv`;

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csvContent);
  } catch (error: any) {
    console.error('Ошибка при генерации CSV отчета:', error);
    res.status(500).json({ error: `Ошибка формирования CSV: ${error.message || error}` });
  }
});

// 2.1. REANALYZE CALL WITH SPEECHKIT & GIGACHAT (152-ФЗ Compliant)
app.post('/api/calls/:id/reanalyze', async (req, res) => {
  const { id } = req.params;
  const userRole = getCurrentUserRole(req);
  if (userRole === 'viewer' || userRole === 'operator') {
    return res.status(403).json({ error: 'Недостаточно прав для переанализа (доступно только Администраторам и Управляющим)' });
  }

  const {
    model: modelOverride,
    sttProvider,
    transcriptionModel,
    transcription_model,
    forceRetranscribe,
    forceAnalyzeNoSpeech,
  } = req.body || {};
  const wantsForceAnalyzeNoSpeech = Boolean(forceAnalyzeNoSpeech);
  if (wantsForceAnalyzeNoSpeech && userRole !== 'admin') {
    return res.status(403).json({
      error: 'Принудительный пересчёт записи без речи доступен только Администратору',
    });
  }
  const rawRequestedStt = sttProvider ?? transcriptionModel ?? transcription_model;
  const normalizedStt = rawRequestedStt ? normalizeSttProvider(String(rawRequestedStt)) : undefined;
  const shouldForceRetranscribe =
    forceRetranscribe !== undefined
      ? Boolean(forceRetranscribe)
      : Boolean(normalizedStt || wantsForceAnalyzeNoSpeech);
  try {
    const updatedCall = await performCallReanalysis(id, modelOverride, {
      sttProvider: normalizedStt,
      forceRetranscribe: shouldForceRetranscribe,
      isManual: true,
      forceAnalyzeNoSpeech: wantsForceAnalyzeNoSpeech,
    });
    const isModelUnavailableFallback = Boolean(
      updatedCall &&
        updatedCall.summary_source === 'template' &&
        updatedCall.fallback_reason &&
        !/<\s*10\s*сек|0\s*сек/i.test(updatedCall.fallback_reason)
    );
    if (isModelUnavailableFallback) {
      return res.status(503).json({
        error: `Анализ выполнен резервным генератором, модель недоступна: ${updatedCall.fallback_reason}`,
        fallback_used: true,
        fallback_reason: updatedCall.fallback_reason,
        call: updatedCall,
      });
    }
    res.json(updatedCall);
  } catch (err: any) {
    const reason = err?.fallbackReason || err?.message || 'Внутренняя ошибка переанализа звонка';
    const isMissingKey = Boolean(
      err?.isGigaChatUnavailable ||
      /ключ\s+отсутств|не\s+настроен|unauthorized|401|403/i.test(reason)
    );
    const isJsonFormat = Boolean(
      !isMissingKey &&
      (err?.isJsonFormatError ||
        /ошибка\s+формата|некорректн\w*\s+json|json\.parse|unexpected\s+token|unterminated\s+string|в\s+позиции/i.test(reason))
    );
    const statusCode =
      err?.statusCode || (isMissingKey || isJsonFormat || err?.preservedPreviousResult ? 503 : 500);
    const errorType = isMissingKey ? 'missing_key' : isJsonFormat ? 'json_format' : 'model_error';
    res.status(statusCode).json({
      error: reason,
      fallback_reason: reason,
      error_type: errorType,
      preserved_previous_result: Boolean(err?.preservedPreviousResult),
    });
  }
});

// 2.2. GENERATE NEXT STEPS WITH AI FOR CALL (Для администратора салона)
app.post('/api/calls/:id/generate-next-steps', async (req, res) => {
  const { id } = req.params;
  const userRole = getCurrentUserRole(req);
  if (userRole === 'viewer') {
    return res.status(403).json({ error: 'Недостаточно прав для формирования следующих шагов (доступно Администраторам, Управляющим и Операторам)' });
  }

  const db = readDb();
  const callIndex = db.calls.findIndex((c: any) => c.call_id === id);
  if (callIndex === -1) {
    return res.status(404).json({ error: 'Звонок не найден' });
  }

  const call = db.calls[callIndex];
  try {
    const salonName = getEffectiveSalonName(db.config);
    const { steps, items } = await generateNextStepsWithAI(call, salonName);

    call.next_steps = steps;
    call.next_steps_items = items;
    call.next_steps_generated_at = new Date().toISOString();

    db.calls[callIndex] = call;
    writeStore(db);

    appendLog('info', 'gigachat', `Сформирован список Next Steps (${steps.length} задач) для звонка ${id}`);

    res.json({
      success: true,
      next_steps: steps,
      next_steps_items: items,
      next_steps_generated_at: call.next_steps_generated_at,
      call: call
    });
  } catch (err: any) {
    console.error('Ошибка при генерации Next Steps:', err);
    res.status(500).json({ error: err.message || 'Ошибка генерации списка следующих шагов' });
  }
});

// 2.3. UPDATE NEXT STEPS (отметка выполненных задач, добавление пользовательских шагов)
app.put('/api/calls/:id/next-steps', (req, res) => {
  const { id } = req.params;
  const userRole = getCurrentUserRole(req);
  if (userRole === 'viewer') {
    return res.status(403).json({ error: 'Недостаточно прав для редактирования следующих шагов' });
  }

  const db = readDb();
  const callIndex = db.calls.findIndex((c: any) => c.call_id === id);
  if (callIndex === -1) {
    return res.status(404).json({ error: 'Звонок не найден' });
  }

  const call = db.calls[callIndex];
  const { next_steps } = req.body;
  const rawItems = req.body.next_steps_items || req.body.items;

  if (Array.isArray(rawItems)) {
    call.next_steps_items = rawItems.map((item: any, idx: number) => ({
      id: item.id || `step-${Date.now()}-${idx + 1}`,
      text: typeof item === 'string' ? item : item.text,
      completed: typeof item === 'object' ? Boolean(item.completed) : false,
    }));
    call.next_steps = call.next_steps_items.map((i: any) => i.text);
  } else if (Array.isArray(next_steps)) {
    call.next_steps = next_steps;
  }

  db.calls[callIndex] = call;
  writeStore(db);

  res.json({ success: true, call });
});

// 2.4. CLARIFY CALL CONTEXT & FACT-CHECK WITH GIGACHAT
app.post('/api/calls/:id/clarify-context', async (req, res) => {
  const { id } = req.params;
  const { question, model } = req.body;

  if (!question || typeof question !== 'string' || !question.trim()) {
    return res.status(400).json({ error: 'Вопрос для уточнения контекста обязателен для заполнения' });
  }

  const db = readDb();
  const callIndex = db.calls.findIndex((c: any) => c.call_id === id);
  if (callIndex === -1) {
    return res.status(404).json({ error: 'Звонок не найден' });
  }

  const call = db.calls[callIndex];
  try {
    const salonName = getEffectiveSalonName(db.config);
    const result = await clarifyCallContextWithGigaChat({
      call,
      question: question.trim(),
      salonName,
      forceModel: model
    });

    const clarificationEntry: ContextClarification = {
      id: `clarify-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
      question: question.trim(),
      answer: result.answer,
      model: result.model,
      provider: result.provider,
      timestamp: result.timestamp,
      tokens_used: result.tokens_used
    };

    if (!Array.isArray(call.context_clarifications)) {
      call.context_clarifications = [];
    }
    call.context_clarifications.unshift(clarificationEntry);

    db.calls[callIndex] = call;
    writeStore(db);

    appendLog('info', 'gigachat', `Уточнен контекст звонка ${id} через ${result.provider} по вопросу: "${question.trim().slice(0, 50)}..."`);

    res.json({
      success: true,
      clarification: clarificationEntry,
      call
    });
  } catch (err: any) {
    console.error('Ошибка уточнения контекста звонка в GigaChat:', err);
    res.status(500).json({ error: err.message || 'Ошибка обработки запроса к GigaChat' });
  }
});

// 3. ANALYZE NEW CALL (REST API)
app.post('/api/calls/analyze', async (req, res) => {
  const { transcript, client_name, operator_name, duration_seconds, model, audioBase64, timestamp } = req.body;
  const db = readDb();
  const currentUser = getCurrentUser(req);
  const isolationCtx = getSalonIsolationContext(db);
  const resolvedSalonScope = normalizeSalonScope(isolationCtx.salonName) || undefined;
  const resolvedSalonId = currentUser?.salon_id || isolationCtx.salonId || resolvedSalonScope || 'default';
  const selectedModel = model || db.config.activeModel || 'GigaChat:Ultra';
  const resolvedTimestamp = (typeof timestamp === 'string' && timestamp.trim()) ? timestamp.trim() : new Date().toISOString();

  const durationSec = duration_seconds !== undefined ? Number(duration_seconds) : 120;

  // Handle 0 duration and calls under 10 seconds immediately without hallucinating dialogues
  if (durationSec < 10) {
    const newCallId = `call-${Date.now()}`;
    const shortCall: CallRecord = {
      call_id: newCallId,
      timestamp: resolvedTimestamp,
      duration_seconds: durationSec,
      model_used: selectedModel,
      transcript: durationSec === 0
        ? 'Звонок не состоялся. Длительность разговора 00:00 (пропущенный вызов или сброс). Запись разговора и стенограмма отсутствуют.'
        : 'Разговор не состоялся (длительность менее 10 сек, диалог отсутствует).',
      summary: durationSec === 0
        ? 'Пропущенный звонок (00:00)'
        : `Разговор не состоялся: длительность ${durationSec} сек (менее 10 секунд), диалог отсутствует.`,
      key_facts: {
        is_dispute: false,
        dispute_reason: null,
        promises: [],
        tone_client: 'нейтральный',
        tone_manager: 'нейтральный',
        call_outcome: 'не состоялся',
        booking_status: 'не применимо',
        client_issue: durationSec === 0 ? 'Звонок 00:00 / не отвечен' : 'Звонок менее 10 секунд / диалог отсутствует'
      },
      trigger_phrases: [],
      recommendations: ['При необходимости связаться с клиентом повторно.'],
      operator_score: null,
      operator_comment: durationSec === 0
        ? 'Разговор не состоялся: длительность вызова 00:00.'
        : `Оценка не выставляется: разговор не состоялся (длительность ${durationSec} сек менее 10 секунд, диалог отсутствует).`,
      client_name: client_name || 'Новый клиент',
      operator_name: operator_name || 'Менеджер салона',
      status: durationSec === 0 ? 'missed' : 'completed',
      is_answered: false,
      salon_id: resolvedSalonId,
      vats_domain: isolationCtx.restDomain || undefined,
      salon_scope: resolvedSalonScope,
    };

    db.calls.unshift(shortCall);
    writeDb(db);
    notifyCallAnalyzed(shortCall);
    return res.json(shortCall);
  }

  const newCallId = `call-${Date.now()}`;
  const newCall: CallRecord = {
    call_id: newCallId,
    timestamp: resolvedTimestamp,
    duration_seconds: durationSec,
    model_used: selectedModel,
    transcript: transcript || 'Обработка аудио...',
    summary: '',
    key_facts: {
      is_dispute: false,
      dispute_reason: null,
      promises: [],
      tone_client: 'нейтральный',
      tone_manager: 'нейтральный',
      call_outcome: 'успешно'
    },
    trigger_phrases: [],
    recommendations: [],
    operator_score: 10,
    operator_comment: '',
    client_name: client_name || 'Новый клиент',
    operator_name: operator_name || 'Менеджер салона',
    status: 'processing',
    salon_id: resolvedSalonId,
    vats_domain: isolationCtx.restDomain || undefined,
    salon_scope: resolvedSalonScope,
  };

  // Add processing entry
  db.calls.unshift(newCall);
  writeDb(db);

  try {
    const sttOverride = req.body?.transcription_model ? normalizeSttProvider(String(req.body.transcription_model)) : undefined;
    const analysisResult = await analyzeCallTextOrAudio(
      selectedModel,
      transcript || '',
      audioBase64,
      false,
      durationSec,
      sttOverride,
      newCall.timestamp,
      { callId: newCallId }
    );

    // Update in Db
    const updatedDb = readDb();
    const callIdx = updatedDb.calls.findIndex((c: any) => c.call_id === newCallId);
    
    if (callIdx !== -1) {
      const isDeferredAsr = analysisResult.status === 'needs_transcription';
      const isFailed = !isDeferredAsr && isTechnicalErrorResult(analysisResult);
      updatedDb.calls[callIdx] = {
        ...updatedDb.calls[callIdx],
        ...analysisResult,
        status: isDeferredAsr ? 'needs_transcription' : (isFailed ? 'failed' : 'completed')
      } as CallRecord;
      
      const savedCall = updatedDb.calls[callIdx];
      writeDb(updatedDb);

      // Trigger real-time toast notification for managers & admins
      notifyCallAnalyzed(savedCall);

      // Trigger automatic integrations ONLY on successful analysis (YClients is strictly read-only)
      if (!isFailed && savedCall.status === 'completed') {
        if (updatedDb.config.vk.enabled) {
          await sendToVk(savedCall, updatedDb.config.vk);
        }
      }

      res.json(savedCall);
    } else {
      res.status(500).json({ error: 'Внутренняя ошибка базы данных' });
    }
  } catch (err: any) {
    const errorDb = readDb();
    const callIdx = errorDb.calls.findIndex((c: any) => c.call_id === newCallId);
    if (callIdx !== -1) {
      errorDb.calls[callIdx].status = 'failed';
      errorDb.calls[callIdx].error_message = err.message || String(err);
      writeDb(errorDb);
    }
    appendLog('error', 'system', `Ошибка во время анализа звонка ${newCallId}: ${err.message}`);
    res.status(500).json({ error: 'Ошибка во время анализа звонка', details: err.message });
  }
});

// Защита от гонок: отслеживаем номер последнего запущенного переанализа для каждого callId,
// чтобы зависший старый запрос (например, GigaASR на ретраях) не перезаписал более свежую транскрибацию Yandex SpeechKit.
const latestReanalysisSeqByCallId = new Map<string, number>();

// Core reanalysis logic for a call (reusable by API and background worker)
async function performCallReanalysis(
  callId: string,
  modelOverride?: string,
  options?: {
    sttProvider?: SttProvider;
    forceRetranscribe?: boolean;
    isManual?: boolean;
    forceAnalyzeNoSpeech?: boolean;
  }
): Promise<any> {
  const reanalysisSeq = (latestReanalysisSeqByCallId.get(callId) || 0) + 1;
  latestReanalysisSeqByCallId.set(callId, reanalysisSeq);
  const isStaleReanalysis = () => latestReanalysisSeqByCallId.get(callId) !== reanalysisSeq;

  const db = readDb();
  const callIdx = db.calls.findIndex((c: any) => c.call_id === callId);
  if (callIdx === -1) {
    throw new Error('Звонок не найден в базе данных');
  }

  const call = db.calls[callIdx];

  // If call duration is less than 10s or 0 or missed, do not attempt AI analysis
  if (call.duration_seconds < 10 || call.duration_seconds === 0 || call.is_answered === false || call.status === 'missed') {
    const shortReason =
      call.duration_seconds === 0
        ? 'длительность звонка < 10 сек (0 сек / пропущен)'
        : `длительность звонка < 10 сек (${call.duration_seconds} сек)`;
    console.warn(`[GigaChat FALLBACK] Анализ выполнен локальным резервом. Причина: ${shortReason}`);
    call.operator_score = null;
    call.status = call.duration_seconds === 0 ? 'missed' : 'completed';
    call.transcript = call.duration_seconds === 0
      ? 'Звонок не состоялся. Длительность разговора 00:00 (пропущенный вызов или сброс). Запись разговора и стенограмма отсутствуют.'
      : 'Разговор не состоялся (длительность менее 10 сек, диалог отсутствует).';
    call.summary = call.duration_seconds === 0
      ? (call.type === 'incoming' ? 'Пропущенный входящий звонок (00:00)' : 'Непринятый исходящий звонок (00:00)')
      : `Разговор не состоялся: длительность ${call.duration_seconds} сек (менее 10 секунд), диалог отсутствует.`;
    call.operator_comment = call.duration_seconds === 0
      ? 'Разговор не состоялся: длительность вызова 00:00.'
      : `Оценка не выставляется: разговор не состоялся (длительность ${call.duration_seconds} сек менее 10 секунд, диалог отсутствует).`;
    call.booking_status = 'не применимо';
    call.summary_source = 'template';
    call.mistakes_source = 'template';
    call.feedback_source = 'template';
    call.fallback_reason = shortReason;
    call.key_facts = {
      is_dispute: false,
      dispute_reason: null,
      promises: [],
      tone_client: 'нейтральный',
      tone_manager: 'нейтральный',
      call_outcome: 'не состоялся',
      booking_status: 'не применимо',
      client_issue: call.duration_seconds === 0 ? 'Звонок 00:00' : 'Звонок менее 10 секунд / диалог отсутствует'
    };
    call.recommendations = call.type === 'incoming'
      ? ['Рекомендуется перезвонить клиенту для уточнения цели обращения.']
      : ['Попробовать связаться с клиентом повторно в другое время.'];
    db.calls[callIdx] = call;
    writeDb(db);
    return call;
  }

  const isErroneousTranscript = !call.transcript ||
    call.transcript === 'Загрузка аудиозаписи...' ||
    call.transcript === 'Обработка аудио...' ||
    call.transcript.startsWith('Аудиозапись не была') ||
    call.transcript.startsWith('Стенограмма отсутствует') ||
    call.transcript.includes('Запись разговора и стенограмма отсутствуют') ||
    call.transcript.includes('Разговор не состоялся') ||
    call.transcript.includes('не содержит разборчивой речи') ||
    call.transcript.includes('Стенограмма ожидает') ||
    call.transcript.includes('ожидает расшифровки') ||
    call.transcript.includes('ожидает распознавания') ||
    call.transcript.includes('Аудиозапись звонка доступна') ||
    call.transcript.includes('Стенограмма не сформирована') ||
    call.transcript.includes('не была загружена') ||
    call.transcript.includes('предоставьте аудиозапись') ||
    call.transcript.includes('исчерпан лимит') ||
    call.transcript.includes('лимит токенов') ||
    call.transcript.includes('превышена квота') ||
    call.transcript.includes('resource_exhausted') ||
    call.transcript.includes('rate-limits') ||
    call.transcript.includes('Gemini') ||
    call.transcript.includes('Ошибка:') ||
    call.transcript.includes('Ошибка распознавания') ||
    call.transcript.includes('отсутствует диалог') ||
    call.transcript.includes('Автоответчик:') ||
    call.transcript.includes('автоответчик') ||
    call.transcript.includes('Сработал автоответчик') ||
    call.transcript.includes('линия занята');

  // If the call has audio, prioritize fresh transcription, but retain valid existing transcript as fallback
  const existingTranscript = (!isErroneousTranscript && call.transcript && call.transcript.length > 20) ? call.transcript : '';

  const selectedModel = (modelOverride as GigaChatModel) || db.config.default_gigachat_model || db.config.activeModel || 'GigaChat:Ultra';
  const previousCompletedSnapshot: CallRecord | null =
    call.status === 'completed' ? JSON.parse(JSON.stringify(call)) : null;

  // При ручном пересчёте уже завершённой карточки не переводим её заранее в 'processing' и не затираем стенограмму,
  // чтобы при сбое модели прежний успешный анализ гарантированно оставался нетронутым в БД и UI.
  if (options?.isManual && previousCompletedSnapshot) {
    call.retry_count = (call.retry_count || 0) + 1;
    call.last_retry_at = new Date().toISOString();
    db.calls[callIdx] = call;
    writeDb(db);
  } else {
    // Mark status as processing and record attempt metadata
    call.status = 'processing';
    call.transcript = existingTranscript || 'Загрузка аудиозаписи...';
    call.error_message = undefined;
    call.retry_count = (call.retry_count || 0) + 1;
    call.last_retry_at = new Date().toISOString();
    db.calls[callIdx] = call;
    writeDb(db);
  }

  try {
    let audioUrl = call.audio_url;
    const authCtx = getMegafonAuthContext(db);
    const megafonToken = authCtx.activeToken;
    const cleanToken = authCtx.jsonRpcToken;

    let audioBase64: { data: string; mimeType: string } | null = null;
    let audioDownloadFailed = false;
    let isPreparedWav = false;

    // 0. Если ранее аудио (или готовый WAV 16кГц) было сохранено для отложенного повтора в S3 / локальном хранилище —
    // загружаем напрямую без повторного скачивания и без повторной конвертации WAV!
    if (call.pending_asr_s3_key || call.pending_asr_local_path) {
      const pendingBuf = await loadPendingTranscriptionAudio({
        s3Key: call.pending_asr_s3_key,
        localPath: call.pending_asr_local_path,
      });
      if (pendingBuf && pendingBuf.length > 0) {
        isPreparedWav = Boolean(call.pending_asr_wav_ready);
        audioBase64 = {
          data: pendingBuf.toString('base64'),
          mimeType: isPreparedWav ? 'audio/wav' : (call.pending_asr_mime_type || 'audio/mpeg'),
        };
        appendLog(
          'info',
          'speechkit',
          `[Повтор ASR] Загружено сохранённое аудио звонка ${callId} (${Math.round(pendingBuf.length / 1024)} КБ, WAV готов: ${isPreparedWav ? 'да — без повторной конвертации' : 'нет'}).`
        );
      }
    }

    // Для парных зальных записей ПК-рекордера (rx1=Менеджер, rx2=Гость) загружаем оба трека из кэша или S3-архива (.enc)
    let hallPairBuffers:
      | {
          rx1?: Buffer;
          rx2?: Buffer;
          rx1DurationHint?: number;
          rx2DurationHint?: number;
        }
      | undefined;

    if (call.source === 'hall' && (call.role_source === 'device' || Boolean(call.hall_pair_tracks?.rx1 || call.hall_pair_tracks?.rx2))) {
      const loadPairTrackBuffer = async (trackKey: 'rx1' | 'rx2'): Promise<Buffer | undefined> => {
        const trackMeta = call.hall_pair_tracks?.[trackKey];
        if (!trackMeta) return undefined;
        const cacheId = trackMeta.cacheCallId || `${callId}__${trackKey}`;
        const cachedTrack = readAudioFromCache(cacheId, null);
        if (cachedTrack?.buffer?.length) {
          return cachedTrack.buffer;
        }
        if (trackMeta.archiveS3Key && !call.audio_deleted) {
          try {
            const decryptedTrack = await downloadEncryptedAudioOriginalFromS3(
              trackMeta.archiveS3Key,
              trackMeta.mimeType || 'audio/wav'
            );
            if (decryptedTrack?.buffer?.length) {
              saveAudioToCache(decryptedTrack.buffer, decryptedTrack.mimeType, cacheId, null);
              return decryptedTrack.buffer;
            }
          } catch (trackErr: any) {
            appendLog(
              'warning',
              'hall',
              `Не удалось восстановить трек ${trackKey} записи ПК-рекордера ${callId} из S3: ${trackErr?.message || trackErr}`
            );
          }
        }
        return undefined;
      };

      const rx1Buf = await loadPairTrackBuffer('rx1');
      const rx2Buf = await loadPairTrackBuffer('rx2');
      if (rx1Buf || rx2Buf) {
        hallPairBuffers = {
          rx1: rx1Buf,
          rx2: rx2Buf,
          rx1DurationHint: call.hall_pair_tracks?.rx1?.durationSeconds,
          rx2DurationHint: call.hall_pair_tracks?.rx2?.durationSeconds,
        };
        if (!audioBase64) {
          const primaryBuf = rx1Buf || rx2Buf!;
          const primaryMime =
            (rx1Buf ? call.hall_pair_tracks?.rx1?.mimeType : call.hall_pair_tracks?.rx2?.mimeType) || 'audio/wav';
          audioBase64 = {
            data: primaryBuf.toString('base64'),
            mimeType: primaryMime,
          };
        }
      }
    }

    // Сначала проверяем локальный кэш аудио (на случай если файл уже загружен)
    if (!audioBase64) {
      const cachedBeforeLookup = readAudioFromCache(callId, audioUrl);
      if (cachedBeforeLookup) {
        audioBase64 = {
          data: cachedBeforeLookup.buffer.toString('base64'),
          mimeType: cachedBeforeLookup.mimeType,
        };
      } else if (call.source === 'hall' && call.hall_archive_s3_key && !call.audio_deleted) {
        try {
          const lowerOrig = (call.original_filename || '').toLowerCase();
          const fallbackHallMime = lowerOrig.endsWith('.wav')
            ? 'audio/wav'
            : lowerOrig.endsWith('.m4a') || lowerOrig.endsWith('.mp4')
            ? 'audio/mp4'
            : 'audio/mpeg';
          const decrypted = await downloadEncryptedAudioOriginalFromS3(
            call.hall_archive_s3_key,
            fallbackHallMime
          );
          if (decrypted && decrypted.buffer.length > 0) {
            saveAudioToCache(decrypted.buffer, decrypted.mimeType, callId, audioUrl);
            audioBase64 = {
              data: decrypted.buffer.toString('base64'),
              mimeType: decrypted.mimeType,
            };
          }
        } catch (s3RestoreErr: any) {
          appendLog('warning', 'hall', `Не удалось восстановить оригинал зальной записи ${callId} из S3: ${s3RestoreErr?.message || s3RestoreErr}`);
        }
      }
    }

    // If it is a real Megafon call, lookup direct link ONLY if audioUrl is missing or is a web report link
    const needsLinkLookup = !audioBase64 && (
      !audioUrl ||
      audioUrl.includes('/reports/mgf_calls/') ||
      audioUrl.includes('uuid=')
    );
    if (callId.startsWith('megafon-real-') && needsLinkLookup) {
      const commId = callId.replace('megafon-real-', '');
      if (authCtx.apiVersion === 'rest_wcgp' && authCtx.restDomain && authCtx.restToken && call.timestamp) {
        try {
          const callDt = new Date(call.timestamp);
          if (!isNaN(callDt.getTime())) {
            appendLog('info', 'megafon', `[Переанализ/Авто-Повтор] Поиск записи в истории WCGP для звонка ${commId}...`);
            const { calls: wcgpRows } = await getWcgpHistory(authCtx.restDomain, authCtx.restToken, {
              start: new Date(callDt.getTime() - 2 * 3600 * 1000),
              end: new Date(callDt.getTime() + 2 * 3600 * 1000)
            });
            const matched = wcgpRows.find(r => r.uid === commId || `megafon-real-${r.uid}` === callId);
            if (matched?.record) {
              audioUrl = matched.record;
            }
          }
        } catch (wcgpErr: any) {
          console.warn('[WCGP Reanalysis lookup error]', wcgpErr?.message || wcgpErr);
        }
      } else if (cleanToken) {
        appendLog('info', 'megafon', `[Переанализ/Авто-Повтор] Поиск актуальной прямой ссылки для звонка ${commId}...`);
        const directLink = await findRealRecordingLinkFromApi(commId, cleanToken);
        if (directLink) {
          audioUrl = directLink;
        }
      }
    }

    if (!audioBase64) {
      if (audioUrl) {
        appendLog('info', 'megafon', `[Переанализ/Авто-Повтор] Скачивание аудиозаписи с ${audioUrl}...`);
        audioBase64 = await downloadAudioAsBase64(audioUrl, megafonToken, callId);
        if (!audioBase64) {
          audioDownloadFailed = true;
          appendLog('warning', 'megafon', `[Переанализ/Авто-Повтор] Не удалось скачать аудиозапись.`);
        } else {
          appendLog('success', 'megafon', `[Переанализ/Авто-Повтор] Аудиозапись успешно скачана.`);
        }
      } else {
        audioDownloadFailed = true;
      }
    }

    if (audioBase64 && call.source !== 'hall' && !call.phone_archive_s3_key && !call.audio_deleted) {
      await archivePhoneCallOriginalIfNeeded(callId, Buffer.from(audioBase64.data, 'base64'), audioBase64.mimeType);
    }

    const activeStt = resolveActiveSttProvider(options?.sttProvider);
    const failedPreviousStt = call.transcription_engine === 'none';
    const previousStt =
      call.transcription_engine && call.transcription_engine !== 'none'
        ? normalizeSttProvider(call.transcription_engine)
        : null;
    const engineSwitched = Boolean(failedPreviousStt || (previousStt && activeStt !== previousStt));

    const shouldRetranscribeFromAudio = Boolean(
      (options?.forceRetranscribe || engineSwitched || !existingTranscript) &&
      (audioBase64 || hallPairBuffers) &&
      !audioDownloadFailed
    );
    const isMissingPairTrack = Boolean(
      call.hall_missing_pair_track ||
      call.hall_pair_status === 'single_track_timeout' ||
      (hallPairBuffers && (!hallPairBuffers.rx1 || !hallPairBuffers.rx2))
    );
    const onHallProgress =
      call.source === 'hall'
        ? (completedSegments: number, totalSegments: number) => {
            try {
              const progressDb = readDb();
              const idx = (progressDb.calls || []).findIndex((c: CallRecord) => c.call_id === callId);
              if (idx !== -1 && progressDb.calls[idx].status === 'processing') {
                progressDb.calls[idx].transcription_status = `Зальная запись: расшифровка ${completedSegments}/${totalSegments} сегментов`;
                writeDb(progressDb);
              }
            } catch {
              // ignore non-critical progress update errors
            }
          }
        : undefined;

    const reanalysisTimestamp = call.timestamp || (call.key_facts as any)?.call_datetime || undefined;
    const analysisResult = await analyzeCallTextOrAudio(
      selectedModel,
      shouldRetranscribeFromAudio ? '' : existingTranscript,
      audioBase64 || undefined,
      audioDownloadFailed,
      call.duration_seconds,
      activeStt,
      reanalysisTimestamp,
      {
        isManual: options?.isManual,
        callId,
        isPreparedWav,
        deferredAttempt: call.pending_asr_attempts || 0,
        source: call.source,
        hallSource: call.hall_source,
        roleSource: call.role_source,
        managerName: call.operator_name || undefined,
        hallPairBuffers,
        missingPairTrack: isMissingPairTrack,
        onHallProgress,
        forceAnalyzeNoSpeech: options?.forceAnalyzeNoSpeech,
      }
    );

    if (isStaleReanalysis()) {
      appendLog(
        'info',
        'speechkit',
        `Устаревший фоновый переанализ (${getSttProviderLabel(activeStt)}) для звонка ${callId} проигнорирован, так как запущен более новый запрос.`
      );
      const currentDb = readDb();
      const existingLatest = currentDb.calls.find((c: any) => c.call_id === callId);
      return existingLatest || call;
    }

    const finalDb = readDb();
    const finalCallIdx = finalDb.calls.findIndex((c: any) => c.call_id === callId);
    if (finalCallIdx !== -1) {
      // Дополнительная страховка: если при ручном пересчёте ранее был успешный модельный анализ,
      // а сейчас модель вернула заглушку из-за ошибки — не перезаписываем карточку шаблоном.
      const isModelErrorTemplate =
        options?.isManual &&
        previousCompletedSnapshot?.summary_source === 'model' &&
        analysisResult.summary_source === 'template' &&
        Boolean(analysisResult.fallback_reason) &&
        !/<\s*10\s*сек|0\s*сек|очередь|автоответчик|не дошёл до менеджера|пустая стенограмма/i.test(
          analysisResult.fallback_reason || ''
        );
      if (isModelErrorTemplate) {
        const protectErr: any = new Error(analysisResult.fallback_reason || 'Модель недоступна');
        protectErr.fallbackReason = analysisResult.fallback_reason;
        protectErr.statusCode = 503;
        protectErr.preservedPreviousResult = true;
        throw protectErr;
      }

      // Если при ручной перетранскрибации завершённой карточки выбранный STT упал —
      // не затираем предыдущий успешный результат карточкой с ошибкой, возвращаем ошибку в UI.
      const isManualSttFailureOnCompleted =
        options?.isManual &&
        Boolean(previousCompletedSnapshot) &&
        Boolean(analysisResult.error_message) &&
        analysisResult.transcription_engine === 'none';
      if (isManualSttFailureOnCompleted) {
        const sttErr: any = new Error(analysisResult.error_message || 'Ошибка распознавания речи');
        sttErr.fallbackReason = analysisResult.error_message;
        sttErr.statusCode = 503;
        sttErr.preservedPreviousResult = true;
        throw sttErr;
      }

      const isDeferredAsr = analysisResult.status === 'needs_transcription';
      const isNoSpeech = analysisResult.status === 'no_speech';
      const isFailed =
        !isDeferredAsr &&
        !isNoSpeech &&
        ((audioDownloadFailed && !existingTranscript) ||
          Boolean(analysisResult.error_message) ||
          isTechnicalErrorResult(analysisResult));
      const previousPendingMeta = {
        s3Key: finalDb.calls[finalCallIdx].pending_asr_s3_key,
        localPath: finalDb.calls[finalCallIdx].pending_asr_local_path,
      };
      const nextStatus: CallRecord['status'] = isDeferredAsr
        ? 'needs_transcription'
        : isNoSpeech
        ? 'no_speech'
        : (isFailed ? 'failed' : 'completed');

      finalDb.calls[finalCallIdx] = {
        ...finalDb.calls[finalCallIdx],
        ...analysisResult,
        verification_report: analysisResult.verification_report,
        verification_flags: analysisResult.verification_flags,
        missed_opportunities: analysisResult.missed_opportunities,
        fallback_reason: analysisResult.summary_source === 'model' ? undefined : analysisResult.fallback_reason,
        error_message: analysisResult.error_message || undefined,
        status: nextStatus,
        ...(nextStatus === 'completed'
          ? {
              transcription_status: undefined,
              hall_status_label:
                finalDb.calls[finalCallIdx].hall_status_label === HALL_NO_SPEECH_STATUS_LABEL
                  ? undefined
                  : analysisResult.hall_status_label ?? finalDb.calls[finalCallIdx].hall_status_label,
              asr_fail_reason: undefined,
              asr_failed_model: undefined,
              asr_last_request_id: undefined,
              asr_endpoint_path: undefined,
              asr_catalog_verdict: undefined,
              asr_catalog_summary: undefined,
              asr_404_consecutive_failures: undefined,
              pending_asr_alert_sent_at: undefined,
              pending_asr_s3_key: undefined,
              pending_asr_local_path: undefined,
              pending_asr_wav_ready: undefined,
              pending_asr_mime_type: undefined,
              pending_asr_retry_after: undefined,
              pending_asr_last_error: undefined,
            }
          : {}),
        ...(nextStatus === 'no_speech'
          ? {
              transcription_status: HALL_NO_SPEECH_STATUS_LABEL,
              hall_status_label: HALL_NO_SPEECH_STATUS_LABEL,
              hall_class: undefined,
              hall_record_class: undefined,
              hall_consultation: undefined,
              evaluation: undefined,
              criteria_scores: undefined,
              structured_summary: undefined,
              next_steps: [],
              next_steps_items: [],
              tags: [],
              operator_score: null,
              operator_mistakes: [],
              recommendations: [],
              asr_fail_reason: undefined,
              asr_failed_model: undefined,
              asr_last_request_id: undefined,
              asr_endpoint_path: undefined,
              asr_catalog_verdict: undefined,
              asr_catalog_summary: undefined,
              asr_404_consecutive_failures: undefined,
              pending_asr_alert_sent_at: undefined,
              pending_asr_s3_key: undefined,
              pending_asr_local_path: undefined,
              pending_asr_wav_ready: undefined,
              pending_asr_mime_type: undefined,
              pending_asr_retry_after: undefined,
              pending_asr_last_error: undefined,
              fallback_reason: undefined,
              error_message: undefined,
            }
          : {}),
        is_demo: false,
        model_used: selectedModel,
        gigachat_model: selectedModel.startsWith('GigaChat') ? (selectedModel as GigaChatModel) : 'GigaChat:Ultra'
      };
      if (audioUrl) {
        finalDb.calls[finalCallIdx].audio_url = audioUrl;
      }
      const savedCall = finalDb.calls[finalCallIdx];
      writeDb(finalDb);

      if ((nextStatus === 'completed' || nextStatus === 'no_speech') && (previousPendingMeta.s3Key || previousPendingMeta.localPath)) {
        deletePendingTranscriptionAudio(previousPendingMeta).catch(() => {});
      }

      // Trigger real-time toast notification for managers & admins
      notifyCallAnalyzed(savedCall);

      if (!isFailed && savedCall.status === 'completed') {
        // Trigger automatic integrations only upon successful processing (YClients is strictly read-only)
        if (finalDb.config.vk.enabled) {
          await sendToVk(savedCall, finalDb.config.vk);
        }
      }

      return savedCall;
    } else {
      throw new Error('Внутренняя ошибка базы данных при сохранении результатов');
    }
  } catch (err: any) {
    if (!isStaleReanalysis()) {
      const errorDb = readDb();
      const finalCallIdx = errorDb.calls.findIndex((c: any) => c.call_id === callId);
      if (finalCallIdx !== -1) {
        if (options?.isManual && previousCompletedSnapshot) {
          // Сохраняем прежний завершённый результат анализа без перезаписи статусом failed или шаблоном
          errorDb.calls[finalCallIdx] = {
            ...previousCompletedSnapshot,
            retry_count: (previousCompletedSnapshot.retry_count || 0) + 1,
            last_retry_at: new Date().toISOString(),
          };
          writeDb(errorDb);
          err.preservedPreviousResult = true;
        } else {
          errorDb.calls[finalCallIdx].status = 'failed';
          errorDb.calls[finalCallIdx].error_message = err.message || String(err);
          writeDb(errorDb);
        }
      }
    }
    appendLog('error', 'system', `Ошибка во время анализа звонка ${callId}: ${err.message}`);
    throw err;
  }
}

// ============================================================================
// PERSISTED BATCH REANALYSIS QUEUE (survives server restarts & flushes S3)
// ============================================================================
let batchQueueRunnerActive = false;

async function runPersistedBatchQueue(triggerReason: 'manual' | 'resume_after_restart' = 'manual'): Promise<void> {
  if (batchQueueRunnerActive) {
    return;
  }
  batchQueueRunnerActive = true;
  try {
    let initialDb = readDb();
    if (!initialDb.batchQueue || initialDb.batchQueue.status !== 'running') {
      return;
    }

    const activeStt = resolveActiveSttProvider(initialDb.batchQueue.sttProvider);
    const activeSttLabel = getSttProviderLabel(activeStt);
    if (triggerReason === 'resume_after_restart') {
      const q = initialDb.batchQueue;
      appendLog(
        'info',
        'speechkit',
        `[BatchQueue] Возобновление прерванного массового прогона (${q.id}) после рестарта: осталось ${q.pendingCallIds.length}, уже обработано ${q.processedCallIds.length}, ошибок ${q.failedCallIds.length}.`
      );
      console.log(
        `[BatchQueue] Resuming interrupted batch queue ${q.id}: pending=${q.pendingCallIds.length}, processed=${q.processedCallIds.length}, failed=${q.failedCallIds.length}`
      );
    }

    while (!isServerShuttingDown) {
      const loopDb = readDb();
      const q = loopDb.batchQueue;
      if (!q || q.status !== 'running') {
        break;
      }

      if (q.pendingCallIds.length === 0) {
        loopDb.batchQueue = finalizeBatchQueueIfDone(q);
        writeDb(loopDb);
        const doneQ = loopDb.batchQueue;
        appendLog(
          'success',
          'speechkit',
          `Пакетный переанализ (${activeSttLabel}) завершен: успешно обработано ${doneQ.processedCallIds.length} из ${doneQ.totalCount} звонков (ошибок: ${doneQ.failedCallIds.length}).`
        );
        try {
          await flushStoreWrite();
          await flushSyncToS3('batch_queue_complete', getFullDataForSync);
        } catch (flushErr: any) {
          console.warn('[BatchQueue] Предупреждение при финальном флаше S3:', flushErr?.message || flushErr);
        }
        break;
      }

      const nextCallId = q.pendingCallIds[0];
      const modelOverride = q.modelOverride;
      const sttProvider = resolveActiveSttProvider(q.sttProvider);
      const forceRetranscribe = q.forceRetranscribe !== false;

      loopDb.batchQueue = markBatchItemStarted(q, nextCallId);
      writeDb(loopDb);

      try {
        await performCallReanalysis(nextCallId, modelOverride, {
          sttProvider,
          forceRetranscribe,
        });
        const afterDb = readDb();
        if (afterDb.batchQueue) {
          afterDb.batchQueue = markBatchItemCompleted(afterDb.batchQueue, nextCallId);
          writeDb(afterDb);
        }
      } catch (err: any) {
        const errMsg = err?.message || String(err);
        console.warn(`[BatchReanalyze] Ошибка обработки звонка ${nextCallId}:`, errMsg);
        const afterDb = readDb();
        if (afterDb.batchQueue) {
          afterDb.batchQueue = markBatchItemFailed(afterDb.batchQueue, nextCallId, errMsg);
          writeDb(afterDb);
        }
      }

      if (isServerShuttingDown) {
        break;
      }

      await new Promise(r => setTimeout(r, 600));
    }
  } finally {
    batchQueueRunnerActive = false;
  }
}

// Status endpoint for persisted batch reanalysis queue
app.get('/api/calls/batch-reanalyze/status', requireRole(['admin', 'manager']), (_req, res) => {
  const db = readDb();
  const q = db.batchQueue || null;
  res.json({
    running: batchQueueRunnerActive,
    queue: q
      ? {
          id: q.id,
          status: q.status,
          totalCount: q.totalCount,
          pendingCount: q.pendingCallIds.length,
          processedCount: q.processedCallIds.length,
          failedCount: q.failedCallIds.length,
          currentCallId: q.currentCallId,
          startedAt: q.startedAt,
          updatedAt: q.updatedAt,
          completedAt: q.completedAt,
          resumeCount: q.resumeCount,
        }
      : null,
    s3SyncPending: getS3SyncPendingState(),
  });
});

// Batch re-analyze all un-transcribed calls or calls with audio (REST API)
app.post('/api/calls/batch-reanalyze', async (req, res) => {
  const userRole = getCurrentUserRole(req);
  if (userRole === 'viewer' || userRole === 'operator') {
    return res.status(403).json({ error: 'Недостаточно прав для пакетной обработки (доступно только Администраторам и Управляющим)' });
  }

  const db = readDb();
  const modelOverride = req.body?.model;

  const candidates = db.calls.filter((c: any) =>
    c.duration_seconds > 0 &&
    c.audio_url &&
    (
      !c.transcript ||
      c.transcript.length < 35 ||
      c.transcript.includes('Стенограмма ожидает') ||
      c.transcript.includes('не содержит разборчивой речи') ||
      c.transcript.includes('Загрузка аудиозаписи') ||
      c.operator_comment?.includes('Аудиозапись доступна в плеере') ||
      c.operator_comment?.includes('Сработал автоответчик') ||
      c.operator_comment?.includes('не состоялся') ||
      c.summary?.includes('доступна для прослушивания в плеере') ||
      c.status === 'failed' ||
      c.status === 'processing'
    )
  );

  const batchStt = resolveActiveSttProvider(req.body?.sttProvider);
  const activeSttLabel = getSttProviderLabel(batchStt);

  const candidateIds = candidates.map((c: any) => c.call_id).filter(Boolean);
  db.batchQueue = createOrMergeBatchQueue(db.batchQueue, candidateIds, {
    modelOverride,
    sttProvider: batchStt,
    forceRetranscribe: true,
  });
  writeDb(db);

  appendLog(
    'info',
    'speechkit',
    `Запущен пакетный переанализ (${activeSttLabel}) для ${db.batchQueue.pendingCallIds.length} звонков (очередь ${db.batchQueue.id} сохранена в хранилище)...`
  );

  // Start persisted background queue processing
  runPersistedBatchQueue('manual').catch((err: any) => {
    console.error('[BatchQueue] Непредвиденная ошибка фоновой очереди:', err?.message || err);
  });

  res.json({
    success: true,
    queueId: db.batchQueue.id,
    totalQueued: db.batchQueue.pendingCallIds.length,
    message: `Запущен фоновый переанализ для ${db.batchQueue.pendingCallIds.length} звонков через ${activeSttLabel} и GigaChat.`
  });
});

// 4. SIMULATE WEBHOOK FROM MEGAFON ATS (Section 2.1) - DISABLED PER CUSTOMER REQUEST
app.post('/api/calls/simulate-webhook', async (req, res) => {
  appendLog('warning', 'megafon', 'Запрос на симуляцию звонка отклонен: функция генерации тестовых звонков отключена.');
  return res.status(403).json({ error: 'Функция генерации тестовых и демо-звонков отключена.' });
});


// 5. GET LOGS (Admin only)
app.get('/api/logs', (req, res) => {
  const userRole = getCurrentUserRole(req);
  if (userRole !== 'admin') {
    return res.status(403).json({ error: 'Журнал системных логов доступен только администратору системы' });
  }
  const db = readDb();
  res.json(db.logs);
});

// 6. CLEAR LOGS (Admin only)
app.post('/api/logs/clear', (req, res) => {
  const userRole = getCurrentUserRole(req);
  if (userRole !== 'admin') {
    return res.status(403).json({ error: 'Очистка логов доступна только администратору системы' });
  }
  const db = readDb();
  db.logs = [
    {
      id: `log-${Date.now()}`,
      timestamp: new Date().toISOString(),
      type: 'info',
      module: 'system',
      message: 'Журнал аудита успешно очищен администратором.'
    }
  ];
  writeDb(db);
  res.json({ success: true });
});

// 7. GET CONFIG (Sensitive tokens masked for non-admins)
app.get('/api/config', (req, res) => {
  const db = readDb();
  const userRole = getCurrentUserRole(req);
  const transcriptionModel = resolveActiveSttProvider();
  const yandexConfigured = isYandexAuthConfigured();
  const tbankConfigured = isTbankVoiceKitConfigured();
  const gigaamCfg = getGigaAmConfig();

  const sttMeta = {
    transcriptionModel,
    yandexSpeechKit: {
      ...(db.config.yandexSpeechKit || {}),
      configured: yandexConfigured,
    },
    tbankVoiceKit: {
      configured: tbankConfigured,
    },
    gigaamV3: {
      apiUrl: gigaamCfg.apiUrl,
      variant: gigaamCfg.variant,
      configured: isGigaAmConfigured(),
    },
  };

  const envTtl = getTtlPolicyDays();
  const effectiveTtlSettings = {
    audioDays: db.config.ttlSettings?.audioDays || envTtl.audioDays,
    transcriptDays: db.config.ttlSettings?.transcriptDays || envTtl.transcriptDays,
    fullDeleteDays: db.config.ttlSettings?.fullDeleteDays || envTtl.fullDeleteDays,
    accessLogDays: db.config.ttlSettings?.accessLogDays || 365,
  };

  if (userRole === 'admin') {
    return res.json({
      ...db.config,
      ...sttMeta,
      ttlSettings: effectiveTtlSettings,
      salonTimeZone: resolveReportTimeZone(),
      salonName: getEffectiveSalonName(db.config),
    });
  }

  // Sanitize config for non-admin roles
  const safeConfig = {
    ...db.config,
    ...sttMeta,
    ttlSettings: effectiveTtlSettings,
    salonTimeZone: resolveReportTimeZone(),
    salonName: getEffectiveSalonName(db.config),
    credentials: undefined, // strip credentials
    megafon: {
      ...db.config.megafon,
      token: '••••••••',
      lkPassword: '••••••••'
    },
    vk: {
      ...db.config.vk,
      token: '••••••••'
    },
    yclients: {
      ...db.config.yclients,
      login: db.config.yclients?.login || '',
      password: db.config.yclients?.password ? '••••••••' : '',
      userToken: db.config.yclients?.userToken ? '••••••••' : '',
      partnerToken: db.config.yclients?.partnerToken ? '••••••••' : '',
      readOnly: true
    }
  };

  res.json(safeConfig);
});

// 8. UPDATE CONFIG (Admin only)
app.post('/api/config', (req, res) => {
  const userRole = getCurrentUserRole(req);
  if (userRole !== 'admin') {
    return res.status(403).json({ error: 'Изменение настроек системы доступно только администратору' });
  }
  const db = readDb();
  const body = req.body || {};

  if (body.megafon) {
    if (body.megafon.pollingIntervalMinutes !== undefined) {
      const parsed = parseInt(String(body.megafon.pollingIntervalMinutes), 10);
      body.megafon.pollingIntervalMinutes = isNaN(parsed) ? 5 : Math.max(1, parsed);
    }
  }

  const envUpdates: Record<string, string> = {};

  if (body.salonName !== undefined) {
    const cleanSalon = resolveSalonName({
      configSalonName: String(body.salonName),
      envSalonName: getEnvValue('SALON_NAME'),
    });
    db.config.salonName = cleanSalon;
    envUpdates.SALON_NAME = cleanSalon;
    if (!db.config.credentials) db.config.credentials = {};
    db.config.credentials.salonName = cleanSalon;
  }

  if (body.transcriptionModel !== undefined) {
    const normalizedStt = normalizeSttProvider(String(body.transcriptionModel));
    body.transcriptionModel = normalizedStt;
    db.config.transcriptionModel = normalizedStt;
    if (!db.config.credentials) db.config.credentials = {};
    db.config.credentials.transcriptionModel = normalizedStt;
    envUpdates.STT_PROVIDER = normalizedStt;
  }

  if (body.default_gigachat_model || body.activeModel) {
    const m = String(body.default_gigachat_model || body.activeModel).trim();
    if (['GigaChat:Lite', 'GigaChat:Pro', 'GigaChat:Max', 'GigaChat:Ultra'].includes(m)) {
      envUpdates.GIGACHAT_MODEL = m;
    }
  }

  if (!db.config.credentials) db.config.credentials = {};

  if (body.megafon) {
    if (body.megafon.apiVersion !== undefined) {
      const v = body.megafon.apiVersion === 'rest_wcgp' ? 'rest_wcgp' : 'json_rpc';
      db.config.credentials.megafonApiVersion = v;
      envUpdates.MEGAFON_API_VERSION = v;
    }
    if (body.megafon.apiUrl !== undefined) {
      const rawApiUrl = String(body.megafon.apiUrl).trim();
      if (rawApiUrl && isForbiddenLegacyMegafonUrl(rawApiUrl)) {
        return res.status(400).json({
          error: `Устаревший адрес ${rawApiUrl} запрещён. Используйте ${DEFAULT_MEGAFON_API_URL}.`,
        });
      }
      const normalizedUrl = normalizeMegafonApiUrl(rawApiUrl);
      db.config.megafon.apiUrl = normalizedUrl;
      db.config.credentials.megafonApiUrl = normalizedUrl;
      envUpdates.MEGAFON_API_URL = normalizedUrl;
    }
    if (body.megafon.reportId !== undefined && body.megafon.reportId !== '') {
      const parsedReportId = parseMegafonReportId(body.megafon.reportId);
      if (parsedReportId === null) {
        return res.status(400).json({
          error: 'report_id МегаФон должен быть положительным целым числом.',
        });
      }
      db.config.megafon.reportId = parsedReportId;
      db.config.credentials.megafonReportId = parsedReportId;
      envUpdates.MEGAFON_REPORT_ID = String(parsedReportId);
    }
    if (body.megafon.token !== undefined && body.megafon.token !== '••••••••') {
      const t = String(body.megafon.token).trim();
      db.config.credentials.megafonToken = t;
      envUpdates.MEGAFON_TOKEN = t;
    }
    if (body.megafon.restDomain !== undefined) {
      const d = String(body.megafon.restDomain).trim();
      db.config.credentials.megafonRestDomain = d;
      envUpdates.MEGAFON_REST_DOMAIN = d;
    }
    if (body.megafon.restToken !== undefined && body.megafon.restToken !== '••••••••') {
      const rt = String(body.megafon.restToken).trim();
      db.config.credentials.megafonRestToken = rt;
      envUpdates.MEGAFON_REST_TOKEN = rt;
    }
    if (body.megafon.crmToken !== undefined && body.megafon.crmToken !== '••••••••') {
      const ct = String(body.megafon.crmToken).trim();
      db.config.credentials.megafonCrmToken = ct;
      envUpdates.MEGAFON_CRM_TOKEN = ct;
    }
    if (body.megafon.lkLogin !== undefined) {
      const ll = String(body.megafon.lkLogin).trim();
      db.config.credentials.megafonLkLogin = ll;
      envUpdates.MEGAFON_LK_LOGIN = ll;
    }
    if (body.megafon.lkPassword !== undefined && body.megafon.lkPassword !== '••••••••') {
      const lp = String(body.megafon.lkPassword).trim();
      db.config.credentials.megafonLkPassword = lp;
      envUpdates.MEGAFON_LK_PASSWORD = lp;
    }
    resetMegafonRuntimeState(true);
  }

  if (body.vk) {
    if (body.vk.token !== undefined && body.vk.token !== '••••••••') {
      const vt = String(body.vk.token).trim();
      db.config.credentials.vkToken = vt;
      envUpdates.VK_TOKEN = vt;
    }
    if (body.vk.chatId !== undefined) {
      const vc = String(body.vk.chatId).trim();
      db.config.credentials.vkChatId = vc;
      envUpdates.VK_CHAT_ID = vc;
    }
    if (body.vk.dailyReportEnabled !== undefined) {
      const enabledFlag = Boolean(body.vk.dailyReportEnabled);
      body.vk.dailyReportEnabled = enabledFlag;
      envUpdates.VK_DAILY_REPORT_ENABLED = enabledFlag ? 'true' : 'false';
    }
    if (body.vk.dailyReportTime !== undefined) {
      const normalizedTime = normalizeDailyReportTime(String(body.vk.dailyReportTime));
      body.vk.dailyReportTime = normalizedTime;
      envUpdates.VK_DAILY_REPORT_TIME = normalizedTime;
    }
  }

  let yclientsChanged = false;
  if (body.yclients) {
    if (body.yclients.login !== undefined) {
      const yl = String(body.yclients.login).trim();
      db.config.credentials.yclientsLogin = yl;
      envUpdates.YCLIENTS_LOGIN = yl;
      yclientsChanged = true;
    }
    if (body.yclients.password !== undefined && body.yclients.password !== '••••••••') {
      const ypass = String(body.yclients.password).trim();
      db.config.credentials.yclientsPassword = ypass;
      envUpdates.YCLIENTS_PASSWORD = ypass;
      yclientsChanged = true;
    }
    if (body.yclients.userToken !== undefined && body.yclients.userToken !== '••••••••') {
      const yu = String(body.yclients.userToken).trim();
      db.config.credentials.yclientsUserToken = yu;
      envUpdates.YCLIENTS_USER_TOKEN = yu;
      yclientsChanged = true;
    }
    if (body.yclients.partnerToken !== undefined && body.yclients.partnerToken !== '••••••••') {
      const yp = String(body.yclients.partnerToken).trim();
      db.config.credentials.yclientsPartnerToken = yp;
      envUpdates.YCLIENTS_PARTNER_TOKEN = yp;
      yclientsChanged = true;
    }
    if (body.yclients.salonId !== undefined) {
      const ys = String(body.yclients.salonId).trim();
      db.config.credentials.yclientsSalonId = ys;
      envUpdates.YCLIENTS_SALON_ID = ys;
      yclientsChanged = true;
    }
  }

  const nextYclients = {
    ...db.config.yclients,
    ...(body.yclients || {}),
    login:
      body.yclients?.login !== undefined
        ? String(body.yclients.login).trim()
        : db.config.yclients?.login || '',
    password:
      body.yclients?.password !== undefined && body.yclients.password !== '••••••••'
        ? String(body.yclients.password).trim()
        : db.config.yclients?.password || '',
    partnerToken:
      body.yclients?.partnerToken !== undefined && body.yclients.partnerToken !== '••••••••'
        ? String(body.yclients.partnerToken).trim()
        : db.config.yclients?.partnerToken || '',
    userToken:
      body.yclients?.userToken !== undefined && body.yclients.userToken !== '••••••••'
        ? String(body.yclients.userToken).trim()
        : db.config.yclients?.userToken || '',
    salonId:
      body.yclients?.salonId !== undefined
        ? String(body.yclients.salonId).trim()
        : db.config.yclients?.salonId || '',
    readOnly: true,
  };

  db.config = {
    ...db.config,
    ...body,
    salonName: db.config.salonName || getEffectiveSalonName(db.config),
    megafon: {
      ...db.config.megafon,
      ...(body.megafon || {})
    },
    vk: {
      ...db.config.vk,
      ...(body.vk || {})
    },
    yclients: nextYclients
  };

  if (yclientsChanged) {
    clearYclientsCache();
    clearCrmMastersCache();
  }

  persistServerEnvVars(envUpdates);
  writeDb(db);
  appendLog('info', 'system', `Конфигурация системы успешно обновлена и синхронизирована с переменными сервера (салон: «${db.config.salonName}»). Интервал авто-опроса АТС: ${db.config.megafon.pollingIntervalMinutes} мин.`);
  res.json(db.config);
});

// 8.1. Non-Russian model test endpoints disabled per 152-FZ sovereign regulation
app.post("/api/openrouter/test", async (_req, res) => {
  return res.status(400).json({ success: false, error: "В приложении поддерживаются исключительно отечественные модели (Сбер GigaChat, Yandex Cloud)." });
});

app.post("/api/routerai/test", async (_req, res) => {
  return res.status(400).json({ success: false, error: "В приложении поддерживаются исключительно отечественные модели (Сбер GigaChat, Yandex Cloud)." });
});

// 8.3. TEST GIGACHAT CONNECTION (Russian Sovereign LLM)
app.post('/api/gigachat/test', async (req, res) => {
  const { model } = req.body || {};
  const targetModel: GigaChatModel = model || 'GigaChat:Ultra';
  appendLog('info', 'gigachat', `Тестирование соединения с Сбер GigaChat API (${targetModel})...`);

  try {
    const testSample = 'Менеджер: Добрый день, салон красоты «Лик 28». Клиент: Здравствуйте, хочу узнать стоимость стрижки.';
    const db = readDb();
    const salonName = getEffectiveSalonName(db.config);
    const customPrompt = db.config?.customSystemPrompt || db.config?.credentials?.customSystemPrompt;
    const result = await analyzeWithRetry(testSample, targetModel, (type, msg) => appendLog(type, 'gigachat', msg), undefined, salonName, customPrompt, new Date().toISOString());
    appendLog('success', 'gigachat', `Тест подключения к GigaChat (${targetModel}) успешен!`);
    return res.json({
      success: true,
      message: `Соединение с GigaChat успешно! Модель ${targetModel} работает корректно.`,
      queue: getGigaChatQueueStatus(),
      data: result
    });
  } catch (err: any) {
    appendLog('error', 'gigachat', `Ошибка подключения к GigaChat: ${err.message}`);
    res.status(500).json({ success: false, error: err.message || 'Ошибка подключения к GigaChat', queue: getGigaChatQueueStatus() });
  }
});

// 8.3.1. GIGACHAT QUEUE STATUS
app.get('/api/gigachat/queue', (req, res) => {
  res.json({
    status: 'ok',
    queue: getGigaChatQueueStatus(),
    configured: isGigaChatConfigured()
  });
});

// 8.4. TEST YANDEX SPEECHKIT CONNECTION (Russian Sovereign STT)
app.post('/api/speechkit/test', async (req, res) => {
  appendLog('info', 'speechkit', 'Проверка конфигурации авторизации Yandex Cloud SpeechKit (152-ФЗ)...');
  try {
    const isConfigured = isYandexAuthConfigured();
    if (!isConfigured) {
      appendLog('warning', 'speechkit', 'Сервисный аккаунт Yandex Cloud не настроен (отсутствует authorized_key.json или YC_API_KEY).');
      return res.json({
        success: false,
        configured: false,
        message: 'Сервисный аккаунт Yandex Cloud не настроен. Проверьте монтирование authorized_key.json или переменные окружения.'
      });
    }

    appendLog('success', 'speechkit', 'Авторизация Yandex Cloud настроена корректно.');
    res.json({
      success: true,
      configured: true,
      message: 'Авторизация Yandex Cloud SpeechKit готова к работе.'
    });
  } catch (err: any) {
    appendLog('error', 'speechkit', `Ошибка проверки SpeechKit: ${err.message}`);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 8.5. TRIGGER 152-ФЗ DATA RETENTION CLEANUP
app.post('/api/cleanup/trigger', async (req, res) => {
  appendLog('info', 'cleanup', 'Ручной запуск регламентного удаления устаревших персональных данных по 152-ФЗ...');
  try {
    const result = await runCleanupNow();
    appendLog('success', 'cleanup', `Очистка завершена: удалено аудиозаписей ${result.audioRemoved}, стенограмм ${result.contentRemoved}, логов ${result.logsCleaned}, файлов ${result.tempFilesCleaned}`);
    res.json({
      success: true,
      result
    });
  } catch (err: any) {
    appendLog('error', 'cleanup', `Ошибка при выполнении очистки: ${err.message}`);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 9. MANUAL MANIPULATIONS (Send VK / Send Yclients)
app.post('/api/calls/:id/send-vk', async (req, res) => {
  const userRole = getCurrentUserRole(req);
  if (userRole === 'viewer' || userRole === 'operator') {
    return res.status(403).json({ error: 'Недостаточно прав для отправки уведомлений в VK (только Администратор и Управляющий)' });
  }
  const db = readDb();
  const call = db.calls.find((c: any) => c.call_id === req.params.id);
  if (!call) {
    return res.status(404).json({ error: 'Звонок не найден' });
  }
  const force = req.query.force === 'true' || req.body?.force === true || true; // Manual direct button click forces sending
  const result = await sendToVk(call, db.config.vk, force);
  res.json(result);
});

// 9.1. DAILY KPI REPORT TO VK (scheduled after 21:00 local salon time + manual trigger/preview)
let vkDailyReportInProgress = false;
let vkDailyReportCronTask: ReturnType<typeof cron.schedule> | null = null;

async function runVkDailyReport(options: {
  date?: string;
  force?: boolean;
  trigger?: 'cron' | 'manual';
  tokenOverride?: string;
  chatIdOverride?: string;
} = {}): Promise<{
  success: boolean;
  skipped?: boolean;
  reason?: string;
  date: string;
  timeZone: string;
  metrics?: DailyVkReportMetrics;
  message?: string;
  error?: string;
}> {
  const trigger = options.trigger || 'manual';
  const timeZone = resolveReportTimeZone();
  const now = new Date();
  const todayStr = getLocalDateParts(now, timeZone).dateStr;
  const targetDate = options.date && isValidIsoDateString(options.date) ? options.date : todayStr;

  if (vkDailyReportInProgress) {
    return {
      success: false,
      skipped: true,
      reason: 'already_running',
      date: targetDate,
      timeZone,
      error: 'Выгрузка дневного отчёта в VK уже выполняется.',
    };
  }

  vkDailyReportInProgress = true;
  try {
    const db = readDb();
    const vkCfg: VkConfig = db.config?.vk || { token: '', chatId: '', enabled: false, template: '' };
    const creds = db.config?.credentials || {};
    const token = (options.tokenOverride || vkCfg.token || creds.vkToken || process.env.VK_TOKEN || '').trim();
    const chatId = (options.chatIdOverride || vkCfg.chatId || creds.vkChatId || process.env.VK_CHAT_ID || '').trim();
    const dailyEnabled = vkCfg.dailyReportEnabled !== false;
    const reportTime = normalizeDailyReportTime(vkCfg.dailyReportTime || process.env.VK_DAILY_REPORT_TIME);

    if (trigger === 'cron' && !options.force) {
      if (!vkCfg.enabled || !dailyEnabled || !token || !chatId) {
        return {
          success: true,
          skipped: true,
          reason: !dailyEnabled ? 'daily_report_disabled' : 'vk_not_configured_or_disabled',
          date: targetDate,
          timeZone,
        };
      }

      const dueCheck = isDailyReportDue(now, {
        reportTime,
        timeZone,
        lastSentDate: vkCfg.lastDailyReportDate,
      });

      if (!dueCheck.due) {
        return {
          success: true,
          skipped: true,
          reason: dueCheck.reason,
          date: targetDate,
          timeZone,
        };
      }
    }

    if (!token || !chatId) {
      const errMsg = 'Не настроены VK_TOKEN или VK_CHAT_ID для отправки ежедневного отчёта в VK.';
      if (trigger === 'manual') {
        appendLog('warning', 'vk', `[VK Daily Report] ${errMsg}`);
      }
      return { success: false, date: targetDate, timeZone, error: errMsg };
    }

    const salonName = getEffectiveSalonName(db.config);
    const hallInboxFailedCount = getHallInboxPollerState().lastPollResult?.failedCount || 0;
    const metrics = aggregateDailyCallsReport(db.calls || [], targetDate, {
      timeZone,
      salonName,
      hallInboxFailedCount,
    });
    const message = formatVkDailyReportMessage(metrics);

    appendLog(
      'info',
      'vk',
      `[VK Daily Report] Формирование и отправка итогов дня за ${metrics.formattedDate} (${trigger === 'cron' ? 'авто после 21:00' : 'вручную'}): звонков ${metrics.totalCalls}, пропущено ${metrics.missedCalls}, записей ${metrics.bookingsCount}.`
    );

    const sendRes = await sendVkTextMessage(message, token, chatId);

    const latestDb = readDb();
    if (!latestDb.config.vk) {
      latestDb.config.vk = { token, chatId, enabled: true, template: '' };
    }

    if (sendRes.success) {
      if (targetDate === todayStr || trigger === 'cron') {
        latestDb.config.vk.lastDailyReportDate = targetDate;
      }
      latestDb.config.vk.lastDailyReportSentAt = new Date().toISOString();
      latestDb.config.vk.lastDailyReportError = '';
      writeDb(latestDb);
      appendLog(
        'success',
        'vk',
        `[VK Daily Report] Итоги дня за ${metrics.formattedDate} успешно выгружены в VK (звонков: ${metrics.totalCalls}, пропущено: ${metrics.missedCalls}, записей: ${metrics.bookingsCount}).`
      );
      return {
        success: true,
        date: targetDate,
        timeZone,
        metrics,
        message,
      };
    }

    latestDb.config.vk.lastDailyReportError = sendRes.error || 'Неизвестная ошибка отправки в VK';
    writeDb(latestDb);
    appendLog('error', 'vk', `[VK Daily Report] Ошибка выгрузки за ${metrics.formattedDate}: ${sendRes.error}`);
    return {
      success: false,
      date: targetDate,
      timeZone,
      metrics,
      message,
      error: sendRes.error,
    };
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    appendLog('error', 'vk', `[VK Daily Report] Исключение при формировании отчёта: ${errMsg}`);
    return {
      success: false,
      date: targetDate,
      timeZone,
      error: errMsg,
    };
  } finally {
    vkDailyReportInProgress = false;
  }
}

function initVkDailyReportScheduler(): void {
  if (vkDailyReportCronTask) return;

  // Check every 5 minutes so custom time (>= 21:00) works without restart
  // and missed ticks after a server restart between 21:00 and 23:59 still deliver once per day.
  vkDailyReportCronTask = cron.schedule('*/5 * * * *', () => {
    runVkDailyReport({ trigger: 'cron' }).catch((err) => {
      console.error('[VK Daily Report Cron Error]', err?.message || err);
    });
  });

  // Also run a one-time check shortly after startup in case server booted after 21:00
  setTimeout(() => {
    runVkDailyReport({ trigger: 'cron' }).catch((err) => {
      console.error('[VK Daily Report Startup Check Error]', err?.message || err);
    });
  }, 15000);

  const db = readDb();
  const reportTime = normalizeDailyReportTime(db.config?.vk?.dailyReportTime || process.env.VK_DAILY_REPORT_TIME);
  const tz = resolveReportTimeZone();
  console.log(`[VK Daily Report] Планировщик ежедневной сводки в VK запущен (после ${reportTime}, ${tz})`);
}

app.get('/api/vk/daily-report/preview', requireRole(['admin', 'manager']), (req, res) => {
  const timeZone = resolveReportTimeZone();
  const rawDate = typeof req.query?.date === 'string' ? req.query.date.trim() : '';
  if (rawDate && !isValidIsoDateString(rawDate)) {
    return res.status(400).json({ success: false, error: 'Некорректный формат даты. Используйте YYYY-MM-DD.' });
  }
  const targetDate = rawDate || getLocalDateParts(new Date(), timeZone).dateStr;
  const db = readDb();
  const salonName = getEffectiveSalonName(db.config);
  const hallInboxFailedCount = getHallInboxPollerState().lastPollResult?.failedCount || 0;
  const metrics = aggregateDailyCallsReport(db.calls || [], targetDate, {
    timeZone,
    salonName,
    hallInboxFailedCount,
  });
  const message = formatVkDailyReportMessage(metrics);
  const vkCfg = db.config?.vk;

  res.json({
    success: true,
    date: targetDate,
    timeZone,
    metrics,
    message,
    schedule: {
      enabled: vkCfg?.dailyReportEnabled !== false,
      vkEnabled: !!vkCfg?.enabled,
      time: normalizeDailyReportTime(vkCfg?.dailyReportTime || process.env.VK_DAILY_REPORT_TIME),
      lastDailyReportDate: vkCfg?.lastDailyReportDate || '',
      lastDailyReportSentAt: vkCfg?.lastDailyReportSentAt || '',
      lastDailyReportError: vkCfg?.lastDailyReportError || '',
    },
  });
});

app.post('/api/vk/daily-report/send', requireRole(['admin', 'manager']), async (req, res) => {
  const body = req.body || {};
  const rawDate = typeof body.date === 'string' ? body.date.trim() : '';
  if (rawDate && !isValidIsoDateString(rawDate)) {
    return res.status(400).json({ success: false, error: 'Некорректный формат даты. Используйте YYYY-MM-DD.' });
  }

  const tokenOverride =
    typeof body.token === 'string' && body.token.trim() && body.token !== '••••••••'
      ? body.token.trim()
      : undefined;
  const chatIdOverride =
    typeof body.chatId === 'string' && body.chatId.trim()
      ? body.chatId.trim()
      : undefined;

  const result = await runVkDailyReport({
    date: rawDate || undefined,
    force: body.force !== false,
    trigger: 'manual',
    tokenOverride,
    chatIdOverride,
  });

  const currentUser = getCurrentUser(req);
  logAccess(
    currentUser?.name || 'Администратор',
    'export',
    `Выгрузка итогов дня в VK (${result.date})`,
    req.ip || '127.0.0.1',
    {
      category: 'settings',
      role: currentUser?.role,
      userId: currentUser?.id,
      details: result.success
        ? `Отправлено в VK: звонков ${result.metrics?.totalCalls ?? 0}, записей ${result.metrics?.bookingsCount ?? 0}`
        : `Ошибка отправки: ${result.error || 'неизвестно'}`,
    }
  ).catch(() => {});

  if (!result.success) {
    return res.status(400).json(result);
  }
  res.json(result);
});

app.post('/api/calls/:id/send-yclients', async (_req, res) => {
  appendLog('warning', 'yclients', 'Отклонён запрос на запись в YClients: доступ ограничен режимом «только чтение списка мастеров».');
  return res.status(403).json({
    success: false,
    readOnly: true,
    error: 'Интеграция YClients работает исключительно в режиме чтения списка мастеров. Запись в YClients отключена.',
  });
});

// 9.2. DAILY YCLIENTS MASTERS SYNC (scheduled daily at 08:00 salon local time, strictly read-only)
let yclientsDailySyncInProgress = false;
let yclientsDailySyncCronTask: ReturnType<typeof cron.schedule> | null = null;

async function runYclientsMastersDailySync(options: {
  force?: boolean;
  trigger?: 'cron' | 'startup' | 'manual';
} = {}): Promise<{
  success: boolean;
  skipped?: boolean;
  reason?: string;
  count?: number;
  date: string;
  timeZone: string;
  error?: string;
}> {
  const trigger = options.trigger || 'cron';
  const timeZone = resolveReportTimeZone();
  const now = new Date();
  const todayStr = getLocalDateParts(now, timeZone).dateStr;

  if (yclientsDailySyncInProgress) {
    return {
      success: false,
      skipped: true,
      reason: 'already_running',
      date: todayStr,
      timeZone,
      error: 'Синхронизация списка мастеров YClients уже выполняется.',
    };
  }

  yclientsDailySyncInProgress = true;
  try {
    const db = readDb();
    const ycCfg: YclientsConfig = db.config?.yclients || {
      partnerToken: '',
      salonId: '',
      enabled: false,
      readOnly: true,
    };
    const effCfg = getEffectiveYclientsConfig();
    const hasCredentials = Boolean(effCfg.login && effCfg.password && effCfg.salonId && effCfg.partnerToken);
    const syncTime = normalizeYclientsSyncTime(ycCfg.mastersSyncTime || getEnvValue('YCLIENTS_MASTERS_SYNC_TIME'));

    if (!hasCredentials) {
      return {
        success: true,
        skipped: true,
        reason: 'yclients_not_configured',
        date: todayStr,
        timeZone,
      };
    }

    if (!options.force && (trigger === 'cron' || trigger === 'startup')) {
      const dueCheck = isYclientsDailySyncDue(now, {
        syncTime,
        timeZone,
        lastSyncDate: ycCfg.lastMastersSyncDate,
      });

      if (!dueCheck.due) {
        return {
          success: true,
          skipped: true,
          reason: dueCheck.reason,
          date: todayStr,
          timeZone,
        };
      }
    }

    appendLog(
      'info',
      'yclients',
      `[YClients Daily Sync ${syncTime}] Загрузка актуального списка мастеров из YClients (${trigger === 'manual' ? 'вручную' : 'авто по расписанию 08:00'})...`
    );

    const masters = await fetchYclientsMasters({
      bypassCache: true,
      ignoreEnabledFlag: true,
    });

    const latestDb = readDb();
    if (!latestDb.config.yclients) {
      latestDb.config.yclients = { partnerToken: '', salonId: '', enabled: true, readOnly: true };
    }
    latestDb.config.yclients.readOnly = true;
    latestDb.config.yclients.mastersSyncTime = syncTime;
    if (masters.length > 0) {
      latestDb.config.yclients.syncedMasters = masters;
    }
    latestDb.config.yclients.lastMastersSyncDate = todayStr;
    latestDb.config.yclients.lastMastersSyncAt = new Date().toISOString();
    latestDb.config.yclients.lastMastersSyncError = '';
    writeDb(latestDb);
    clearCrmMastersCache();

    appendLog(
      'success',
      'yclients',
      `[YClients Daily Sync ${syncTime}] Список мастеров успешно обновлён из YClients: ${masters.length} мастеров. Динамический список активирован в системном промпте с приоритетом над резервным.`
    );

    return {
      success: true,
      count: masters.length,
      date: todayStr,
      timeZone,
    };
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    try {
      const latestDb = readDb();
      if (latestDb.config?.yclients) {
        latestDb.config.yclients.lastMastersSyncError = errMsg;
        writeDb(latestDb);
      }
    } catch {
      // ignore
    }
    appendLog('error', 'yclients', `[YClients Daily Sync] Ошибка ежедневного обновления списка мастеров: ${errMsg}`);
    return {
      success: false,
      date: todayStr,
      timeZone,
      error: errMsg,
    };
  } finally {
    yclientsDailySyncInProgress = false;
  }
}

function initYclientsDailySyncScheduler(): void {
  if (yclientsDailySyncCronTask) return;

  // Check every 5 minutes so daily 08:00 sync runs reliably in salon timezone and survives restarts
  yclientsDailySyncCronTask = cron.schedule('*/5 * * * *', () => {
    runYclientsMastersDailySync({ trigger: 'cron' }).catch((err) => {
      console.error('[YClients Daily Sync Cron Error]', err?.message || err);
    });
  });

  // One-time check shortly after startup in case server started after 08:00 and hasn't synced today
  setTimeout(() => {
    runYclientsMastersDailySync({ trigger: 'startup' }).catch((err) => {
      console.error('[YClients Daily Sync Startup Check Error]', err?.message || err);
    });
  }, 12000);

  const status = getYclientsMastersSyncStatus();
  console.log(`[YClients Daily Sync] Планировщик ежедневного обновления мастеров запущен (ежедневно в ${status.syncTime}, ${status.timeZone})`);
}

app.get('/api/yclients/masters-sync/status', requireRole(['admin', 'manager']), (_req, res) => {
  res.json({
    success: true,
    readOnly: true,
    status: getYclientsMastersSyncStatus(),
  });
});

// 10. RE-SEED / SEED DEMO CALLS
app.post('/api/calls/create-demo', (req, res) => {
  res.status(403).json({ success: false, error: 'Функция генерации демонстрационных звонков отключена.' });
});

// 11. STATS CALCULATION
app.get('/api/stats', (req, res) => {
  const currentUser = getCurrentUser(req);
  if (!currentUser) {
    return res.status(401).json({ error: 'Требуется авторизация для доступа к статистике' });
  }

  const db = readDb();
  const baseIsolationCtx = getSalonIsolationContext(db);
  const salonAuth = resolveAuthorizedSalonId({
    userSalonId: currentUser.salon_id,
    requestedSalonId: extractRequestedSalonId(req),
    instanceSalonId: baseIsolationCtx.salonId,
  });
  if (!salonAuth.allowed) {
    return res.status(salonAuth.httpStatus || 403).json({
      error: salonAuth.error || 'Доступ к статистике другого салона запрещён',
    });
  }

  const isolationCtx: SalonIsolationContext = {
    ...baseIsolationCtx,
    salonId: salonAuth.effectiveSalonId,
  };
  const salonCalls: CallRecord[] = deduplicateCalls(db.calls || []).filter(
    (c: any) => validateCallBelongsToSalon(c, isolationCtx).belongs
  );
  const calls: CallRecord[] = salonCalls.filter((c: any) => c.status === 'completed');
  const hallSttBilling = computeHallSttBillingStats(salonCalls);

  if (calls.length === 0) {
    return res.json({
      totalCalls: 0,
      disputeRate: 0,
      averageScore: 0,
      successRate: 0,
      toneStats: {
        client: { neutral: 0, discontent: 0, aggressive: 0 },
        manager: { neutral: 0, calm: 0, defensive: 0 }
      },
      hallSttBilling,
    });
  }

  const total = calls.length;
  const disputes = calls.filter(c => c.key_facts.is_dispute).length;
  const scoredCalls = calls.filter(c => typeof c.operator_score === 'number' && !isNaN(c.operator_score));
  const totalScore = scoredCalls.reduce((acc, c) => acc + (c.operator_score as number), 0);
  const success = calls.filter(c => c.key_facts.call_outcome === 'успешно').length;

  const tone_client = { neutral: 0, discontent: 0, aggressive: 0 };
  const tone_manager = { neutral: 0, calm: 0, defensive: 0 };

  calls.forEach(c => {
    // Client tone mapping
    if (c.key_facts.tone_client === 'нейтральный') tone_client.neutral++;
    else if (c.key_facts.tone_client === 'недовольный') tone_client.discontent++;
    else if (c.key_facts.tone_client === 'агрессивный') tone_client.aggressive++;

    // Manager tone mapping
    if (c.key_facts.tone_manager === 'нейтральный') tone_manager.neutral++;
    else if (c.key_facts.tone_manager === 'спокойный') tone_manager.calm++;
    else if (c.key_facts.tone_manager === 'оборонительный') tone_manager.defensive++;
  });

  // Calculate Hourly Stats (Europe/Samara, UTC+4)
  const hourlyMap: Record<number, { total: number; booked: number; declined: number; consultation: number; disputes: number; totalScore: number; scoreCount: number; missed: number }> = {};
  for (let h = 0; h < 24; h++) {
    hourlyMap[h] = { total: 0, booked: 0, declined: 0, consultation: 0, disputes: 0, totalScore: 0, scoreCount: 0, missed: 0 };
  }

  // Include all calls (both completed and missed for peak load estimation) scoped to the user's salon,
  // excluding hall no_speech recordings from consultation/sentiment/score metrics
  const allCallsForHourly: any[] = salonCalls.filter((c: any) => c.status !== 'no_speech');
  allCallsForHourly.forEach((c: any) => {
    try {
      const d = new Date(c.timestamp);
      if (isNaN(d.getTime())) return;
      const samaraHour = (d.getUTCHours() + 4) % 24;
      const entry = hourlyMap[samaraHour];
      if (!entry) return;

      entry.total++;
      if (c.status === 'missed') {
        entry.missed++;
      }
      const outcome = (c.key_facts?.call_outcome || '').toLowerCase();
      const booking = (c.booking_status || c.key_facts?.booking_status || '').toLowerCase();
      if (booking === 'согласие' || outcome === 'запись') {
        entry.booked++;
      } else if (booking === 'отказ' || outcome === 'отказ') {
        entry.declined++;
      } else {
        entry.consultation++;
      }
      if (c.key_facts?.is_dispute) {
        entry.disputes++;
      }
      if (typeof c.operator_score === 'number' && !isNaN(c.operator_score)) {
        entry.totalScore += c.operator_score;
        entry.scoreCount++;
      }
    } catch {
      // ignore date errors
    }
  });

  const hourlyStats = Object.keys(hourlyMap).map((hStr) => {
    const h = parseInt(hStr, 10);
    const item = hourlyMap[h];
    return {
      hour: h,
      label: `${h < 10 ? '0' : ''}${h}:00`,
      total: item.total,
      booked: item.booked,
      declined: item.declined,
      consultation: item.consultation,
      disputes: item.disputes,
      missed: item.missed,
      avgScore: item.scoreCount > 0 ? Number((item.totalScore / item.scoreCount).toFixed(1)) : 0,
    };
  });

  // Calculate Daily Sentiment & Loyalty Trends (Europe/Samara, UTC+4)
  const daySentimentMap: Record<string, {
    dateKey: string;
    total: number;
    positive: number;
    negative: number;
    neutral: number;
    disputes: number;
    totalScore: number;
    scoreCount: number;
    dObj: Date;
  }> = {};

  allCallsForHourly.forEach((c: any) => {
    try {
      const d = new Date(c.timestamp);
      if (isNaN(d.getTime())) return;
      const samaraDate = new Date(d.getTime() + 4 * 3600 * 1000);
      const dateKey = samaraDate.toISOString().slice(0, 10);

      if (!daySentimentMap[dateKey]) {
        daySentimentMap[dateKey] = {
          dateKey,
          total: 0,
          positive: 0,
          negative: 0,
          neutral: 0,
          disputes: 0,
          totalScore: 0,
          scoreCount: 0,
          dObj: samaraDate,
        };
      }

      const entry = daySentimentMap[dateKey];
      entry.total++;

      const tc = (c.key_facts?.tone_client || '').toLowerCase();
      const score = typeof c.operator_score === 'number' && !isNaN(c.operator_score) ? c.operator_score : null;
      const isDispute = !!c.key_facts?.is_dispute;
      if (isDispute) entry.disputes++;

      if (score !== null) {
        entry.totalScore += score;
        entry.scoreCount++;
      }

      const isNegative = isDispute ||
        ['раздраженный', 'недовольный', 'агрессивный', 'конфликтный', 'грубый'].some(t => tc.includes(t)) ||
        (score !== null && score > 0 && score <= 4);

      const isPositive = !isNegative && (
        ['дружелюбный', 'позитивный', 'благодарный', 'радостный', 'довольный'].some(t => tc.includes(t)) ||
        (score !== null && score >= 8) ||
        (c.booking_status === 'согласие' || c.key_facts?.call_outcome === 'запись')
      );

      if (isNegative) {
        entry.negative++;
      } else if (isPositive) {
        entry.positive++;
      } else {
        entry.neutral++;
      }
    } catch {
      // ignore date errors
    }
  });

  const sortedDays = Object.values(daySentimentMap).sort((a, b) => a.dateKey.localeCompare(b.dateKey));
  const russianDayNames = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
  const russianMonthNames = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

  const sentimentTrends = sortedDays.map((d) => {
    const dParts = new Date(d.dateKey + 'T12:00:00Z');
    const dayOfWeek = russianDayNames[dParts.getUTCDay()];
    const dayNum = dParts.getUTCDate();
    const month = russianMonthNames[dParts.getUTCMonth()];

    const posPct = d.total > 0 ? Math.round((d.positive / d.total) * 100) : 0;
    const negPct = d.total > 0 ? Math.round((d.negative / d.total) * 100) : 0;
    const neuPct = d.total > 0 ? Math.max(0, 100 - posPct - negPct) : 0;
    const nsi = posPct - negPct;
    const avgScore = d.scoreCount > 0 ? Number((d.totalScore / d.scoreCount).toFixed(1)) : null;

    return {
      dateKey: d.dateKey,
      label: `${dayOfWeek}, ${dayNum} ${month}`,
      shortLabel: `${dayNum} ${month}`,
      dayOfWeek,
      total: d.total,
      positive: d.positive,
      negative: d.negative,
      neutral: d.neutral,
      posPct,
      negPct,
      neuPct,
      nsi,
      avgScore,
      disputes: d.disputes,
    };
  });

  const stats: DashboardStats = {
    totalCalls: total,
    disputeRate: Math.round((disputes / total) * 100),
    averageScore: scoredCalls.length > 0 ? Number((totalScore / scoredCalls.length).toFixed(1)) : 0,
    successRate: Math.round((success / total) * 100),
    toneStats: {
      client: tone_client,
      manager: tone_manager
    },
    hourlyStats,
    sentimentTrends,
    hallSttBilling,
  };

  res.json(stats);
});

// Строгая последовательная очередь (concurrency = 1) для поллера hall-inbox/ и пакетной загрузки /api/hall/audio/batch
const hallSequentialPipelineQueue = createHallSequentialPipelineQueue(
  async (callId) => {
    const bootDb = readDb();
    const defaultModel = bootDb.config?.default_gigachat_model || process.env.GIGACHAT_MODEL || 'GigaChat:Ultra';
    await performCallReanalysis(callId, defaultModel, { forceRetranscribe: true });
  },
  {
    onError: (item, err: any) => {
      const msg = err?.message || String(err);
      console.error(`[Hall Pipeline Queue] Ошибка обработки записи ${item.callId} (${item.channel}):`, msg);
      appendLog(
        'error',
        'hall',
        `[Hall Pipeline] Ошибка последовательной обработки записи ${item.callId} (канал ${item.channel}): ${msg}`
      );
    },
  }
);

function triggerHallCallPipelineAsync(callId: string): void {
  hallSequentialPipelineQueue.enqueue(callId, { channel: 'system' });
}

async function sendHallVkAlertMessage(message: string): Promise<void> {
  try {
    const db = readDb();
    const creds: any = db.config?.credentials || {};
    const vkCfg: any = db.config?.vk || {};
    const token = (vkCfg.token || creds.vkToken || process.env.VK_TOKEN || '').trim();
    const chatId = (vkCfg.chatId || creds.vkChatId || process.env.VK_CHAT_ID || '').trim();
    if (!token || !chatId) {
      appendLog('warning', 'vk', '[Hall Alert] Пропущена отправка алерта >13ч в VK (не заданы VK_TOKEN / VK_CHAT_ID).');
      return;
    }
    const res = await sendVkTextMessage(message, token, chatId);
    if (!res.success) {
      appendLog('error', 'vk', `[Hall Alert] Ошибка отправки алерта в VK: ${res.error || 'неизвестно'}`);
    } else {
      appendLog('info', 'vk', '[Hall Alert] Отправлен алерт в VK о превышении лимита 13 часов.');
    }
  } catch (err: any) {
    appendLog('error', 'vk', `[Hall Alert] Сбой отправки алерта в VK: ${err?.message || err}`);
  }
}

function registerHallSignageConsent(call: CallRecord): void {
  const effectiveHallId = (call.hall_id && call.hall_id.trim()) || getHallDefaultId();
  const display = call.hall_id
    ? `Зал ${call.hall_id}`
    : `Зал (${effectiveHallId})`;
  void registerConsent({
    client_phone: display,
    consent_type: 'hall_signage',
    status: 'active',
    call_id: call.call_id,
    call_date: call.started_at || call.timestamp,
    hall_id: effectiveHallId,
  })
    .then((consent) => {
      if (consent?.consent_id && !call.consent_id) {
        const db = readDb();
        const target = (db.calls || []).find((c: CallRecord) => c.call_id === call.call_id);
        if (target && !target.consent_id) {
          target.consent_id = consent.consent_id;
          target.consent_status =
            consent.status === 'expired' ? 'not_applicable' : consent.status;
          target.consent_method = 'hall_signage';
          writeDb(db);
        }
      }
    })
    .catch((err: any) => {
      appendLog(
        'warning',
        'compliance',
        `[152-ФЗ] Не удалось зафиксировать согласие hall_signage для зальной записи ${call.call_id}: ${err?.message || err}`
      );
    });
}

function releaseExpiredHallPairsNow(): number {
  const released = releaseExpiredWaitingHallPairs({
    readDb,
    writeDb,
    appendLog: (type, module, message, details) => appendLog(type, module as any, message, details),
    enqueueCall: (callId) => hallSequentialPipelineQueue.enqueue(callId, { channel: 's3_inbox' }),
  });
  return released.length;
}

function executeHallInboxPoll() {
  const initialDb = readDb();
  const dialogueSettings = getHallDialogueWindowSettings(initialDb.config);
  return runHallInboxPollCycle({
    getDb: readDb,
    persistDb: writeDb,
    enableDialogueWindowStitching: dialogueSettings.enabled,
    getExistingCalls: () => {
      const db = readDb();
      return Array.isArray(db.calls) ? db.calls : [];
    },
    getSalonName: () => {
      const db = readDb();
      return resolveSalonName({
        envSalonName: getEnvValue('SALON_NAME'),
        configSalonName: db.config?.salonName,
        credentialsSalonName: db.config?.credentials?.salonName,
      });
    },
    getSalonTimeZone: () => resolveReportTimeZone(),
    getInboxPrefix: () => {
      const db = readDb();
      return getHallInboxPrefix(getEnvValue('HALL_INBOX_PREFIX') || db.config?.credentials?.hallInboxPrefix);
    },
    appendLog: (type, module, message, details) => appendLog(type, module as any, message, details),
    sendVkAlert: sendHallVkAlertMessage,
    ingestValidatedFile: async (params) => {
      const db = readDb();
      const salonName = resolveSalonName({
        envSalonName: getEnvValue('SALON_NAME'),
        configSalonName: db.config?.salonName,
        credentialsSalonName: db.config?.credentials?.salonName,
      });
      const salonId = resolveEffectiveSalonId({
        envSalonId: getEnvValue('SALON_ID'),
        salonName,
        restDomain: getEnvValue('MEGAFON_REST_DOMAIN') || db.config?.megafon?.restDomain || db.config?.credentials?.megafonRestDomain || '',
        yclientsSalonId: getEnvValue('YCLIENTS_SALON_ID') || db.config?.credentials?.yclientsSalonId || db.config?.yclients?.salonId || '',
      });
      const ingested = ingestHallFileWithPairing({
        readDb,
        writeDb,
        saveAudioToCache,
        buffer: params.buffer,
        filename: params.filename,
        mimeType: params.mimeType,
        validation: params.validation,
        hallSource: params.hallSource,
        hallId: params.hallId,
        deviceId: params.deviceId,
        startedAt: params.startedAt,
        startedAtLocal: params.startedAtLocal,
        startedAtTimezone: params.startedAtTimezone,
        startedAtOffset: params.startedAtOffset,
        startedAtParseStatus: params.startedAtParsed ? 'parsed' : 'manual_required',
        ingestionChannel: 's3_inbox',
        salonId,
        salonTimeZone: resolveReportTimeZone(),
        sourceS3Key: params.sourceS3Key,
        dialogueWindowMeta: params.dialogueWindowMeta,
        onHallConsent: registerHallSignageConsent,
      });
      return {
        callId: ingested.record.call_id,
        startedAt: ingested.record.started_at,
        requiresConfirmation: Boolean(ingested.record.requires_confirmation),
        waitingForPair: ingested.waitingForPair,
        paired: ingested.paired,
        rxChannel: ingested.rxChannel,
        formatConflict: ingested.formatConflict,
        formatConflictWarning: ingested.formatConflictWarning,
      };
    },
    setArchiveKey: (callId, archiveS3Key, encrypted, rxChannel) => {
      setHallTrackArchiveKey({
        readDb,
        writeDb,
        callId,
        archiveS3Key,
        encrypted,
        rxChannel,
      });
    },
    releaseExpiredPairs: releaseExpiredHallPairsNow,
    triggerPipeline: triggerHallCallPipelineAsync,
    pipelineQueue: hallSequentialPipelineQueue,
  });
}

let hallInboxPollTimer: NodeJS.Timeout | null = null;
function initHallInboxPollingScheduler(): void {
  if (hallInboxPollTimer) return;
  const pollIntervalMs = getHallInboxPollIntervalMs();
  const pollIntervalMin = Math.max(1, Math.round(pollIntervalMs / 60000));
  console.log(`[Hall S3 Inbox] Планировщик опроса ${getHallInboxPrefix()} запущен (интервал: ${pollIntervalMin} мин).`);
  setTimeout(() => {
    executeHallInboxPoll().catch((err: any) => {
      console.error('[Hall S3 Inbox] Ошибка стартового опроса:', err?.message || err);
    });
  }, 15000);
  hallInboxPollTimer = setInterval(() => {
    executeHallInboxPoll().catch((err: any) => {
      console.error('[Hall S3 Inbox] Ошибка планового опроса:', err?.message || err);
    });
  }, pollIntervalMs);
}

// Serve Frontend Vite bundle in production / fallback routing
async function startServer() {
  registerAdminHallPollTrigger(executeHallInboxPoll);
  app.use(
    '/api/hall',
    createHallRouter({
      readDb,
      writeDb,
      appendLog: (type, module, message, details) => appendLog(type, module as any, message, details),
      saveAudioToCache,
      triggerPipeline: triggerHallCallPipelineAsync,
      pipelineQueue: hallSequentialPipelineQueue,
      sendVkAlert: sendHallVkAlertMessage,
      runInboxPollNow: executeHallInboxPoll,
      onHallConsent: registerHallSignageConsent,
      getSalonName: () => {
        const db = readDb();
        return resolveSalonName({
          envSalonName: getEnvValue('SALON_NAME'),
          configSalonName: db.config?.salonName,
          credentialsSalonName: db.config?.credentials?.salonName,
        });
      },
    })
  );

  // Never fall through unmatched /api/* routes to HTML SPA fallback
  app.use('/api', (req, res) => {
    res.status(404).json({ error: `API endpoint not found: ${req.method} ${req.originalUrl}` });
  });

  // Always return structured JSON on unexpected /api/* middleware or body-parser errors
  app.use('/api', (err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 600
      ? err.status
      : (typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500);
    const message = err?.type === 'entity.parse.failed'
      ? 'Некорректный формат JSON в теле запроса'
      : (err?.message || 'Внутренняя ошибка сервера');
    if (!res.headersSent) {
      res.status(status).json({ error: message });
    }
  });

  // 1. Mount Vite dev server middleware (non-blocking relative to port bind) or static files (in production)
  if (process.env.NODE_ENV === 'production') {
    app.use(express.static(DIST_PATH));
    app.get('*', (req, res) => {
      const indexPath = path.join(DIST_PATH, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).send('Сборка приложения не найдена. Пожалуйста, выполните "npm run build".');
      }
    });
  } else {
    let viteMiddleware: express.RequestHandler | null = null;
    const viteReadyPromise = import('vite')
      .then(({ createServer: createViteServer }) =>
        createViteServer({
          server: { middlewareMode: true },
          appType: 'spa',
        })
      )
      .then((viteServer) => {
        viteMiddleware = viteServer.middlewares;
        console.log('[Dev] Vite middleware успешно смонтирован в Express');
      })
      .catch((err) => {
        console.error('Не удалось запустить Vite dev server:', err);
      });

    app.use(async (req, res, next) => {
      if (!viteMiddleware) {
        await viteReadyPromise;
      }
      if (viteMiddleware) {
        return viteMiddleware(req, res, next);
      }
      return next();
    });
  }

  // 2. Start HTTP server immediately on 0.0.0.0:3000 so health checks respond right away
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on port ${PORT} (0.0.0.0:${PORT})`);
    // Defer heavy DB decryption / lifecycle logging / consent sync / S3 hydration so port 3000 responds immediately
    setTimeout(() => {
      runPostStartupMaintenance();
    }, 300);
  });
}

function runPostStartupMaintenance() {
  try {
    inspectPreviousRestartAndArmLifecycle();
  } catch (lifeErr: any) {
    console.warn('[Lifecycle] Ошибка инициализации диагностики рестартов:', lifeErr?.message || lifeErr);
  }

  // Диагностика конфигурации GigaChat при старте сервера
  try {
    const bootDb = readDb();
    const gigaStatus = getGigaChatConfigStatus();
    const defaultModel = bootDb.config?.default_gigachat_model || process.env.GIGACHAT_MODEL || 'GigaChat:Ultra';
    if (gigaStatus.configured) {
      console.log(
        `[GigaChat INIT] конфигурация: ок (источник ключа: ${gigaStatus.source}, scope: ${gigaStatus.scope}, модель: ${defaultModel})`
      );
    } else {
      console.warn(
        `[GigaChat INIT] конфигурация: не настроен (отсутствует: ${gigaStatus.missing.join(', ')})`
      );
    }
  } catch (initErr: any) {
    console.warn(`[GigaChat INIT] конфигурация: не настроен (ошибка чтения хранилища: ${initErr?.message || initErr})`);
  }

  // Initialize 152-ФЗ automatic data retention cleanup scheduler
  try {
    initCleanupScheduler();
    console.log('[152-ФЗ] Регламентный планировщик очистки ПДн запущен');
  } catch (cleanErr: any) {
    console.error('[152-ФЗ] Ошибка запуска планировщика очистки:', cleanErr.message);
  }

  // Initialize daily VK KPI report scheduler (after 21:00 salon local time)
  try {
    initVkDailyReportScheduler();
  } catch (vkCronErr: any) {
    console.error('[VK Daily Report] Ошибка запуска планировщика:', vkCronErr.message);
  }

  // Initialize daily YClients masters sync scheduler (daily at 08:00 salon local time)
  try {
    initYclientsDailySyncScheduler();
  } catch (ycCronErr: any) {
    console.error('[YClients Daily Sync] Ошибка запуска планировщика:', ycCronErr.message);
  }

  // Initialize wireless hall-inbox/ S3 poller (every 5 minutes)
  try {
    initHallInboxPollingScheduler();
  } catch (hallPollErr: any) {
    console.error('[Hall S3 Inbox] Ошибка запуска планировщика:', hallPollErr?.message || hallPollErr);
  }

  // Verify Timeweb S3 If-None-Match: * protection and bucket versioning according to unified config (default: preserve — never overwrites console settings on deploy)
  try {
    if (getArchiveS3Client()) {
      const s3VersionSettings = getHallS3VersionCleanupSettings(readDb().config);
      probeAndConfigureHallBucketProtection({
        inboxPrefix: getHallInboxPrefix(),
        desiredVersioningMode: s3VersionSettings.versioningMode,
        appendLog: (type, module, message, details) => appendLog(type, module as any, message, details),
      }).catch((err: any) => {
        console.warn('[S3 Protection] Фоновая проверка версионирования/If-None-Match завершилась ошибкой:', err?.message || err);
      });
    }
  } catch {
    // Non-fatal startup check
  }

  // Initialize periodic S3 noncurrent versions & delete markers cleanup scheduler (never touches current IsLatest=true versions)
  try {
    initS3VersionCleanupScheduler({
      readStore: () => readDb(),
      writeStore: (nextDb) => {
        writeDb(nextDb);
      },
      appendLog: (type, module, message, details) => appendLog(type, module as any, message, details),
    });
  } catch (s3CleanupErr: any) {
    console.error('[S3 Versions Cleanup] Ошибка запуска планировщика:', s3CleanupErr?.message || s3CleanupErr);
  }

  // 152-ФЗ: Синхронизация реестра согласий со всеми звонками в базе
  try {
    const db = readDb();
    if (db.calls && Array.isArray(db.calls) && db.calls.length > 0) {
      syncConsentsFromCalls(db.calls).then(count => {
        if (count > 0) {
          writeDb(db);
          console.log(`[152-ФЗ] Реестр согласий синхронизирован: добавлено ${count} записей`);
        }
      }).catch(err => {
        console.error('[152-ФЗ] Ошибка фоновой синхронизации согласий:', err.message);
      });
    }
  } catch (syncErr: any) {
    console.error('[152-ФЗ] Ошибка инициализации сверки согласий:', syncErr.message);
  }

  // Automatic cleanup of legacy duplicated transcripts (SpeechKit mono echo)
  try {
    const db = readDb();
    let fixedCount = 0;
    if (db.calls && Array.isArray(db.calls)) {
      for (const call of db.calls) {
        if (call.transcript && call.source !== 'hall' && call.role_source !== 'channels' && call.role_source !== 'device') {
          const cleaned = refineTranscriptRoles(fixDuplicatedTranscript(call.transcript));
          if (cleaned !== call.transcript) {
            call.transcript = cleaned;
            fixedCount++;
          }
        }

        // Авто-миграция: обновление маскированного номера клиента до 6 последних цифр
        if (call.call_id === 'megafon-call-89101') {
          call.full_phone = '+79270003344';
          call.client_phone = '+79270003344';
          call.client_phone_masked = '****003344';
          call.client_name = 'Елена Кузнецова (003344)';
          fixedCount++;
        } else if (call.call_id === 'megafon-call-89102') {
          call.full_phone = '+79270006677';
          call.client_phone = '+79270006677';
          call.client_phone_masked = '****006677';
          call.client_name = 'Анна Васильева (006677)';
          fixedCount++;
        } else if (call.call_id === 'megafon-call-89103') {
          call.full_phone = '+79165551500';
          call.client_phone = '+79165551500';
          call.client_phone_masked = '****551500';
          call.client_name = 'Ольга Смирнова (551500)';
          fixedCount++;
        }

        const rawPhone = call.full_phone || call.client_phone;
        if (rawPhone && typeof rawPhone === 'string') {
          const newMasked = maskPhone(rawPhone);
          if (call.client_phone_masked !== newMasked) {
            call.client_phone_masked = newMasked;
            fixedCount++;
          }
          const cleanP = rawPhone.replace(/\D/g, '');
          if (cleanP.length >= 6 && call.client_name) {
            const sixDigits = cleanP.slice(-6);
            if (call.client_name.includes('(')) {
              const base = call.client_name.split('(')[0].trim();
              const expectedName = `${base} (${sixDigits})`;
              if (call.client_name !== expectedName) {
                call.client_name = expectedName;
                fixedCount++;
              }
            } else if (call.client_name === 'Клиент') {
              call.client_name = `Клиент (${sixDigits})`;
              fixedCount++;
            }
          }
        }

        const salonName = getEffectiveSalonName(db.config);
        if (repairCallCopyIfNeeded(call, salonName)) {
          fixedCount++;
        }

        if (call.call_id === 'megafon-real-84462946' && call.summary && (call.summary.includes('ближайшая доступная запись была на завтра') || call.key_facts?.call_outcome === 'запись')) {
          console.log('[Migration] Обнаружен звонок megafon-real-84462946 с устаревшим резюме. Запуск авто-обновления через GigaChat...');
          const anonymized = anonymizeTranscript(call.transcript);
          const currentSalon = getEffectiveSalonName(db.config);
          const customPrompt = db.config?.customSystemPrompt || db.config?.credentials?.customSystemPrompt;
          analyzeWithRetry(anonymized, (db.config.default_gigachat_model || 'GigaChat:Ultra') as GigaChatModel, (l, m) => console.log(`[GigaChat AutoSync] ${m}`), call.duration_seconds, currentSalon, customPrompt, call.timestamp)
            .then(analysis => {
              const updatedDb = readDb();
              const idx = updatedDb.calls.findIndex((c: any) => c.call_id === 'megafon-real-84462946');
              if (idx !== -1) {
                updatedDb.calls[idx].summary = analysis.transcript_summary;
                updatedDb.calls[idx].booking_status = analysis.booking_status || analysis.key_facts?.booking_status;
                if (analysis.formatted_transcript) {
                  updatedDb.calls[idx].transcript = analysis.formatted_transcript;
                }
                updatedDb.calls[idx].key_facts = {
                  ...analysis.key_facts,
                  booking_status: analysis.booking_status || analysis.key_facts?.booking_status,
                  promises: updatedDb.calls[idx].key_facts?.promises || []
                };
                updatedDb.calls[idx].operator_score = analysis.operator_score;
                updatedDb.calls[idx].operator_mistakes = analysis.operator_mistakes || [];
                updatedDb.calls[idx].operator_comment = analysis.operator_comment;
                updatedDb.calls[idx].missed_opportunities = analysis.missed_opportunities;
                updatedDb.calls[idx].verification_report = analysis.verification_report;
                updatedDb.calls[idx].verification_flags = analysis.verification_flags;
                updatedDb.calls[idx].summary_source = analysis.summary_source || 'model';
                updatedDb.calls[idx].mistakes_source = analysis.mistakes_source || 'model';
                updatedDb.calls[idx].feedback_source = analysis.feedback_source || 'model';
                if (analysis.structured_summary) {
                  updatedDb.calls[idx].structured_summary = analysis.structured_summary;
                }
                updatedDb.calls[idx].recommendations = Array.isArray(analysis.recommendations)
                  ? analysis.recommendations
                  : (analysis.recommendations ? [analysis.recommendations] : []);
                writeDb(updatedDb);
                console.log('[Migration] Резюме и итог звонка megafon-real-84462946 успешно актуализированы в базе данных!');
              }
            })
            .catch(err => console.error('[Migration] Ошибка обновления анализа megafon-real-84462946:', err.message));
        }

        // Авто-исправление звонков с ошибками токенов, ложным автоответчиком или placeholder-текстом
        if (
          (call.duration_seconds > 0 || call.audio_url || call.is_answered) &&
          (
            call.summary?.includes('не содержит разборчивой речи') ||
            call.summary?.includes('не была загружена') ||
            call.summary?.includes('Анализ звонка заблокирован') ||
            call.transcript?.includes('не содержит разборчивой речи') ||
            call.transcript?.includes('не была загружена') ||
            call.transcript?.includes('исчерпан лимит') ||
            call.transcript?.includes('Gemini') ||
            call.transcript?.includes('Ошибка:') ||
            call.transcript?.includes('лимит токенов') ||
            call.operator_comment?.includes('Вместо аудиозаписи был передан системный код') ||
            call.operator_comment?.includes('Сработал автоответчик или короткое соединение') ||
            call.operator_comment?.includes('по технической причине')
          )
        ) {
          call.summary = 'Аудиозапись звонка доступна для прослушивания в плеере. Стенограмма ожидает распознавания речи.';
          call.transcript = 'Стенограмма ожидает расшифровки. Аудиозапись доступна в плеере.';
          call.operator_comment = 'Аудиозапись доступна в плеере. Оценка работы оператора ожидает распознавания речи.';
          call.status = 'completed';
          fixedCount++;
        }
      }
      if (fixedCount > 0) {
        writeDb(db);
        console.log(`[Migration] Успешно нормализованы статусы в ${fixedCount} звонках без вызова внешних квот.`);
      }
      if (!Array.isArray(db.calls) || db.calls.length === 0) {
        db.calls = [...SEED_CALLS];
        writeDb(db);
        console.log(`[Seed] Инициализировано ${db.calls.length} начальных звонков с задачами Next Steps.`);
      }
    }
  } catch (mErr: any) {
    console.error('[Migration] Ошибка миграции дублированных стенограмм:', mErr.message);
  }

  // Hydrate database from S3 timeweb.cloud if configured, then check for interrupted batch queue
  performS3Hydration()
    .catch(err => console.error('[S3 Boot Sync Error]', err))
    .finally(() => {
      setTimeout(() => {
        try {
          const db = readDb();
          const { queue, recovered } = recoverInterruptedBatchQueue(db.batchQueue);
          if (recovered && queue) {
            db.batchQueue = queue;
            writeDb(db);
            runPersistedBatchQueue('resume_after_restart').catch((err: any) => {
              console.error('[BatchQueue] Ошибка автовозобновления после рестарта:', err?.message || err);
            });
          }
        } catch (resumeErr: any) {
          console.error('[BatchQueue] Ошибка проверки прерванной очереди при старте:', resumeErr?.message || resumeErr);
        }
      }, 4000);
    });
}

// ============================================================================
// PROCESS LIFECYCLE, RESTART-CAUSE DIAGNOSTICS, MEMORY WATCHDOG & S3 FLUSH
// ============================================================================
let isServerShuttingDown = false;

interface MemorySnapshot {
  rssMb: number;
  heapUsedMb: number;
  heapTotalMb: number;
  heapLimitMb: number;
  heapPercent: number;
  externalMb: number;
  uptimeSec: number;
}

function captureMemorySnapshot(): MemorySnapshot {
  const mem = process.memoryUsage();
  const heapStats = v8.getHeapStatistics();
  const heapLimitMb = Math.round((heapStats.heap_size_limit / 1024 / 1024) * 10) / 10;
  const heapUsedMb = Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10;
  return {
    rssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
    heapUsedMb,
    heapTotalMb: Math.round((mem.heapTotal / 1024 / 1024) * 10) / 10,
    heapLimitMb,
    heapPercent: heapLimitMb > 0 ? Math.round((heapUsedMb / heapLimitMb) * 1000) / 10 : 0,
    externalMb: Math.round((mem.external / 1024 / 1024) * 10) / 10,
    uptimeSec: Math.round(process.uptime()),
  };
}

function writeRestartDiagnosticRecord(record: Record<string, any>) {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(RESTART_DIAG_FILE, JSON.stringify(record, null, 2), 'utf8');
  } catch (err: any) {
    console.error('[Lifecycle] Не удалось записать файл диагностики рестарта:', err?.message || err);
  }
}

function removeRunningPidMarker() {
  try {
    if (fs.existsSync(RUNNING_PID_FILE)) {
      fs.unlinkSync(RUNNING_PID_FILE);
    }
  } catch {
    // ignore
  }
}

function inspectPreviousRestartAndArmLifecycle() {
  let prevDiag: any = null;
  let hadUncleanPidMarker = false;
  let prevPidInfo: any = null;

  try {
    if (fs.existsSync(RESTART_DIAG_FILE)) {
      prevDiag = JSON.parse(fs.readFileSync(RESTART_DIAG_FILE, 'utf8'));
    }
  } catch {
    prevDiag = null;
  }

  try {
    if (fs.existsSync(RUNNING_PID_FILE)) {
      hadUncleanPidMarker = true;
      prevPidInfo = JSON.parse(fs.readFileSync(RUNNING_PID_FILE, 'utf8'));
    }
  } catch {
    hadUncleanPidMarker = fs.existsSync(RUNNING_PID_FILE);
  }

  const startupMem = captureMemorySnapshot();
  if (hadUncleanPidMarker) {
    const lastWatermark = prevDiag?.memory || prevPidInfo?.memory || null;
    const watermarkText = lastWatermark
      ? `RSS=${lastWatermark.rssMb}MB, Heap=${lastWatermark.heapUsedMb}/${lastWatermark.heapLimitMb}MB (${lastWatermark.heapPercent}%), uptime=${lastWatermark.uptimeSec}s`
      : 'метрики памяти недоступны';
    const inferredCause =
      prevDiag?.reason && prevDiag.reason !== 'memory_watermark'
        ? `причина=${prevDiag.reason} (${prevDiag.detail || 'без деталей'})`
        : 'вероятно аварийное завершение ОС (OOM-kill / SIGKILL / внезапный перезапуск контейнера без SIGTERM)';
    const msg = `[Lifecycle] Обнаружен нештатный предыдущий рестарт (PID=${prevPidInfo?.pid ?? '?'}): ${inferredCause}; последний снимок памяти: ${watermarkText}. Текущий PID=${process.pid}, RSS=${startupMem.rssMb}MB.`;
    console.warn(msg);
    try {
      appendLog('warning', 'system', msg);
    } catch {
      // ignore if store not ready yet
    }
  } else if (prevDiag && prevDiag.reason) {
    const prevMem = prevDiag.memory
      ? `RSS=${prevDiag.memory.rssMb}MB, Heap=${prevDiag.memory.heapUsedMb}/${prevDiag.memory.heapLimitMb}MB (${prevDiag.memory.heapPercent}%), uptime=${prevDiag.memory.uptimeSec}s`
      : 'н/д';
    const msg = `[Lifecycle] Причина предыдущего рестарта (${prevDiag.timestamp || 'н/д'}): ${prevDiag.reason}${prevDiag.detail ? ` — ${prevDiag.detail}` : ''}. Память перед остановкой: ${prevMem}. Текущий PID=${process.pid}.`;
    console.log(msg);
    try {
      appendLog('info', 'system', msg);
    } catch {
      // ignore
    }
  } else {
    console.log(
      `[Lifecycle] Чистый старт процесса PID=${process.pid} (RSS=${startupMem.rssMb}MB, Heap=${startupMem.heapUsedMb}/${startupMem.heapLimitMb}MB).`
    );
  }

  // Write active PID lock file for abrupt-death / OOM detection on next boot
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(
      RUNNING_PID_FILE,
      JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        memory: startupMem,
      }),
      'utf8'
    );
  } catch (err: any) {
    console.warn('[Lifecycle] Не удалось записать маркер активного процесса:', err?.message || err);
  }

  // Periodic memory watchdog (every 60s): detects memory pressure & saves watermark before potential OOM-kill
  setInterval(() => {
    const snap = captureMemorySnapshot();
    const highHeap = snap.heapPercent >= 75;
    const highRss = snap.rssMb >= 1400;
    try {
      if (fs.existsSync(DATA_DIR)) {
        fs.writeFileSync(
          RUNNING_PID_FILE,
          JSON.stringify({
            pid: process.pid,
            updatedAt: new Date().toISOString(),
            memory: snap,
          }),
          'utf8'
        );
      }
    } catch {
      // ignore
    }
    if (highHeap || highRss) {
      const warnMsg = `[Lifecycle][MemoryWatchdog] Высокое потребление памяти (риск OOM): RSS=${snap.rssMb}MB, Heap=${snap.heapUsedMb}/${snap.heapLimitMb}MB (${snap.heapPercent}%), External=${snap.externalMb}MB, uptime=${snap.uptimeSec}s`;
      console.warn(warnMsg);
      writeRestartDiagnosticRecord({
        timestamp: new Date().toISOString(),
        pid: process.pid,
        reason: 'memory_watermark',
        detail: warnMsg,
        memory: snap,
      });
      try {
        appendLog('warning', 'system', warnMsg);
      } catch {
        // ignore
      }
    }
  }, 60_000).unref();
}

async function handleGracefulShutdownOrCrash(
  reason: 'SIGTERM' | 'SIGINT' | 'uncaughtException' | 'unhandledRejection',
  errOrDetail?: unknown,
  exitCode: number = 0
) {
  if (isServerShuttingDown) {
    return;
  }
  isServerShuttingDown = true;

  const snap = captureMemorySnapshot();
  const detail =
    errOrDetail instanceof Error
      ? `${errOrDetail.name}: ${errOrDetail.message}`
      : errOrDetail
      ? String(errOrDetail)
      : '';
  const stack = errOrDetail instanceof Error ? errOrDetail.stack : undefined;

  const summaryMsg = `[Lifecycle] Остановка/рестарт сервера: причина=${reason}${detail ? ` (${detail})` : ''}. Память: RSS=${snap.rssMb}MB, Heap=${snap.heapUsedMb}/${snap.heapLimitMb}MB (${snap.heapPercent}%), uptime=${snap.uptimeSec}s.`;
  if (exitCode === 0) {
    console.warn(summaryMsg);
  } else {
    console.error(summaryMsg, stack || '');
  }

  writeRestartDiagnosticRecord({
    timestamp: new Date().toISOString(),
    pid: process.pid,
    reason,
    detail: detail || undefined,
    stack: stack ? stack.slice(0, 2000) : undefined,
    memory: snap,
  });

  // Synchronously persist the restart reason & latest state to local encrypted store
  try {
    const db = readStoreSync();
    db.logs.unshift({
      id: `log-${Date.now()}-lifecycle`,
      timestamp: new Date().toISOString(),
      type: exitCode === 0 ? 'warning' : 'error',
      module: 'system',
      message: summaryMsg,
      details: stack ? stack.slice(0, 1000) : undefined,
    });
    if (db.logs.length > 150) {
      db.logs = db.logs.slice(0, 150);
    }
    writeStoreSyncAtomic(db);
  } catch (storeErr: any) {
    console.error('[Lifecycle] Ошибка аварийного сохранения локального хранилища:', storeErr?.message || storeErr);
  }

  // Guarantee S3 flush before exiting (bounded by 8s timeout so container stop isn't hung)
  try {
    await Promise.race([
      (async () => {
        await flushStoreWrite();
        await flushSyncToS3(`shutdown:${reason}`, getFullDataForSync);
      })(),
      new Promise(resolve => setTimeout(resolve, 8000)),
    ]);
  } catch (s3Err: any) {
    console.error('[Lifecycle] Ошибка финального флаша S3 перед остановкой:', s3Err?.message || s3Err);
  }

  removeRunningPidMarker();
  process.exit(exitCode);
}

process.on('SIGTERM', () => {
  void handleGracefulShutdownOrCrash('SIGTERM', 'Получен сигнал SIGTERM от ОС/контейнера', 0);
});

process.on('SIGINT', () => {
  void handleGracefulShutdownOrCrash('SIGINT', 'Получен сигнал SIGINT', 0);
});

process.on('uncaughtException', (err: Error) => {
  void handleGracefulShutdownOrCrash('uncaughtException', err, 1);
});

process.on('unhandledRejection', (reason: unknown) => {
  const snap = captureMemorySnapshot();
  const detail = reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
  const stack = reason instanceof Error ? reason.stack : undefined;
  const msg = `[Lifecycle] Необработанное отклонение промиса (unhandledRejection): ${detail}. Память: RSS=${snap.rssMb}MB, Heap=${snap.heapUsedMb}/${snap.heapLimitMb}MB (${snap.heapPercent}%).`;
  console.error(msg, stack || '');
  writeRestartDiagnosticRecord({
    timestamp: new Date().toISOString(),
    pid: process.pid,
    reason: 'unhandledRejection',
    detail,
    stack: stack ? stack.slice(0, 2000) : undefined,
    memory: snap,
  });
  try {
    appendLog('error', 'system', msg, stack ? stack.slice(0, 1000) : undefined);
  } catch {
    // ignore
  }
});

startServer();
