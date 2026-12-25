/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { Router, Request, Response } from 'express';
import axios from 'axios';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import path from 'path';
import { S3Client, HeadBucketCommand } from '@aws-sdk/client-s3';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { readStore, writeStore } from '../store/store.js';
import { requireRole, logAccess, getCurrentUser } from './auth.js';
import { hashPassword, verifyPassword } from '../store/user-store.js';
import { invalidateGigaChatTokenCache } from '../services/gigachat-auth.js';
import { invalidateAuthorizedKeyCache, getAuthorizedKeyInfo, getIamToken, testYandexSpeechKit } from '../services/yandex-auth.js';
import { setStoreEncryptionKey, isStoreEncryptionKeyConfigured } from '../store/crypto-store.js';
import { scanTempFiles, cleanTempFiles, runCleanupNow } from '../store/cleanup.js';
import { getDefaultSystemPrompt, clearCrmMastersCache, getCrmMastersWithSource } from '../services/gigachat.js';
import {
  archiveCallsToS3,
  getS3ArchiveStatus,
  listS3Archives,
  probeAndConfigureHallBucketProtection,
} from '../services/s3-archive.js';
import { getHallS3VersionCleanupSettings } from '../services/s3VersionCleanup.js';
import { testTbankVoiceKitConnection, isTbankVoiceKitConfigured } from '../services/tbank-voicekit.js';
import { testGigaAmConnection, getGigaAmConfig, isGigaAmConfigured, normalizeGigaamVariant, normalizeGigaAmEndpointUrl } from '../services/gigaam-asr.js';
import { resolveActiveSttProvider, normalizeSttProvider } from '../services/transcriptionService.js';
import { persistServerEnvVars, getServerEnvStatus, getEnvValue } from '../services/serverEnv.js';
import {
  buildTimewebHallInboxIamPolicy,
  generateHallRecorderKeyPair,
  getHallInboxPrefix,
  getTtlPolicyDays,
  normalizeHallSource,
} from '../services/hallAudioIngestion.js';
import { clearYclientsCache, fetchYclientsMasters, testYclientsReadOnlyConnection, getYclientsMastersSyncStatus } from '../services/yclients.js';
import { normalizeDailyReportTime, resolveReportTimeZone, getLocalDateParts } from '../services/vkDailyReport.js';
import { resolveSalonName } from '../services/salonBranding.js';
import { resolveSalonS3KeyPrefix } from '../services/salonIsolation.js';
import { buildStaffPerformanceReport } from '../services/administratorIdentity.js';
import { createAdminHallRouter } from './adminHall.js';
import {
  DEFAULT_MEGAFON_API_URL,
  isForbiddenLegacyMegafonUrl,
  normalizeMegafonApiUrl,
  parseMegafonReportId,
  resolveMegafonReportId,
} from '../services/megafonJsonRpc.js';
import { SystemCredentials, GigaChatModel, AutoCleanupSettings, LogEntry } from '../types.js';

export const adminRouter = Router();

// Protect all admin routes: only 'admin' role allowed
adminRouter.use(requireRole(['admin']));

// Unified hall recording admin endpoints (halls, sources, contract settings, _unsorted)
adminRouter.use(createAdminHallRouter());

/**
 * GET /api/admin/credentials
 * Возвращает текущие ключи, токены и настройки интеграций.
 */
adminRouter.get('/credentials', async (req: Request, res: Response) => {
  try {
    const store = await readStore();
    const creds: SystemCredentials = store.config.credentials || {};

    const keyInfo = getAuthorizedKeyInfo();
    const rawKeyPath = getEnvValue('YC_SERVICE_ACCOUNT_KEY_FILE') || creds.yandexServiceAccountKeyFile || '';
    const cleanKeyPath = rawKeyPath.length > 200 || rawKeyPath.includes('\n')
      ? (keyInfo.filePath || '/app/keys/authorized_key.json')
      : (rawKeyPath || '/app/keys/authorized_key.json');

    const effectiveSalonName = resolveSalonName({
      envSalonName: getEnvValue('SALON_NAME'),
      configSalonName: store.config.salonName,
      credentialsSalonName: creds.salonName,
    });
    const effectiveGigaKey = getEnvValue('GIGACHAT_AUTH_KEY', 'GIGACHAT_CREDENTIALS') || creds.gigachatAuthKey || '';
    const effectiveYandexKey = getEnvValue('YC_API_KEY') || creds.yandexApiKey || '';
    const effectiveYandexStorageKey = getEnvValue('YC_STORAGE_ACCESS_KEY', 'YC_S3_KEY_ID') || creds.yandexStorageAccessKey || '';
    const effectiveYandexStorageBucket = getEnvValue('YC_STORAGE_BUCKET') || creds.yandexStorageBucket || '';
    const effectiveS3AccessKey = getEnvValue('S3_ACCESS_KEY') || creds.s3AccessKey || '';

    res.json({
      // Салон красоты
      salonName: effectiveSalonName,

      // GigaChat
      gigachatAuthKey: effectiveGigaKey,
      gigachatModel: getEnvValue('GIGACHAT_MODEL', 'GIGACHAT_DEFAULT_MODEL') || creds.gigachatModel || store.config.default_gigachat_model || 'GigaChat:Ultra',
      gigachatScope: getEnvValue('GIGACHAT_SCOPE') || creds.gigachatScope || 'GIGACHAT_API_PERS',
      gigachatConfigured: !!effectiveGigaKey,
      customSystemPrompt: store.config.customSystemPrompt || creds.customSystemPrompt || '',
      defaultSystemPrompt: getDefaultSystemPrompt(effectiveSalonName),
      yclientsMastersSync: getYclientsMastersSyncStatus(),

      // Yandex SpeechKit
      yandexApiKey: effectiveYandexKey,
      yandexFolderId: getEnvValue('YC_FOLDER_ID') || creds.yandexFolderId || '',
      yandexServiceAccountId: getEnvValue('YC_SERVICE_ACCOUNT_ID') || creds.yandexServiceAccountId || keyInfo.serviceAccountId || '',
      yandexServiceAccountKeyFile: cleanKeyPath,
      yandexServiceAccountKeyJson: getEnvValue('YC_SERVICE_ACCOUNT_KEY_JSON') || creds.yandexServiceAccountKeyJson || '',
      yandexKeyInfo: keyInfo,
      yandexConfigured: !!(keyInfo.configured || effectiveYandexKey),
      geminiConfigured: !!process.env.GEMINI_API_KEY,

      // Модель транскрибации речи (STT)
      transcriptionModel: resolveActiveSttProvider(),

      // T-Bank VoiceKit (Тинькофф Облако STT)
      tbankApiKey: getEnvValue('TBANK_VOICEKIT_API_KEY') || creds.tbankApiKey || '',
      tbankSecretKey: getEnvValue('TBANK_VOICEKIT_SECRET_KEY') || creds.tbankSecretKey || '',
      tbankConfigured: isTbankVoiceKitConfigured(),

      // GigaAM v3 (SaluteDevices / Sber ASR)
      gigaamApiUrl: normalizeGigaAmEndpointUrl(getEnvValue('GIGAAM_API_URL') || creds.gigaamApiUrl || '', getGigaAmConfig().variant),
      gigaamApiKey: getEnvValue('GIGAAM_API_KEY') || creds.gigaamApiKey || '',
      gigaamVariant: getGigaAmConfig().variant,
      gigaamConfigured: isGigaAmConfigured(),

      // 152-ФЗ Ключ шифрования БД и ПДн
      storeEncryptionKey: getEnvValue('STORE_ENCRYPTION_KEY') || creds.storeEncryptionKey || '',
      storeEncryptionKeyConfigured: isStoreEncryptionKeyConfigured(),

      // Yandex Object Storage (для аудиозаписей SpeechKit)
      yandexStorageBucket: effectiveYandexStorageBucket,
      yandexStorageAccessKey: effectiveYandexStorageKey,
      yandexStorageSecretKey: getEnvValue('YC_STORAGE_SECRET_KEY', 'YC_S3_SECRET_KEY') || creds.yandexStorageSecretKey || '',
      yandexStorageEndpoint: getEnvValue('YC_STORAGE_ENDPOINT') || creds.yandexStorageEndpoint || 'https://storage.yandexcloud.net',
      yandexStorageRegion: getEnvValue('YC_STORAGE_REGION') || creds.yandexStorageRegion || 'ru-central1',
      yandexStorageConfigured: !!(effectiveYandexStorageKey && effectiveYandexStorageBucket),

      // S3 Timeweb (для резервной копии базы данных)
      s3Endpoint: getEnvValue('S3_ENDPOINT') || creds.s3Endpoint || 'https://s3.timeweb.cloud',
      s3AccessKey: effectiveS3AccessKey,
      s3SecretKey: getEnvValue('S3_SECRET_KEY') || creds.s3SecretKey || '',
      s3BucketName: getEnvValue('S3_BUCKET_NAME') || creds.s3BucketName || '',
      s3KeyPrefix: resolveSalonS3KeyPrefix({
        explicitPrefix: getEnvValue('S3_KEY_PREFIX') || creds.s3KeyPrefix || '',
        salonName: effectiveSalonName,
        restDomain: getEnvValue('MEGAFON_REST_DOMAIN') || creds.megafonRestDomain || store.config.megafon.restDomain || '',
      }),
      s3Region: getEnvValue('S3_REGION') || creds.s3Region || 'ru-1',
      s3Configured: !!effectiveS3AccessKey,
      hallS3UploadKeyId: getEnvValue('HALL_S3_UPLOAD_KEY_ID') || creds.hallS3UploadKeyId || '',
      hallInboxPrefix: getHallInboxPrefix(getEnvValue('HALL_INBOX_PREFIX') || creds.hallInboxPrefix),
      hallRecorderKeyConfigured: Boolean(store.config.hallRecorderAuth?.enabled),

      // Мегафон ВАТС
      megafonApiVersion: getEnvValue('MEGAFON_API_VERSION') || creds.megafonApiVersion || store.config.megafon.apiVersion || 'json_rpc',
      megafonApiUrl: normalizeMegafonApiUrl(getEnvValue('MEGAFON_API_URL') || creds.megafonApiUrl || store.config.megafon.apiUrl),
      megafonReportId: resolveMegafonReportId(getEnvValue('MEGAFON_REPORT_ID') || creds.megafonReportId || store.config.megafon.reportId),
      megafonToken: getEnvValue('MEGAFON_TOKEN') || creds.megafonToken || store.config.megafon.token || '',
      megafonRestDomain: getEnvValue('MEGAFON_REST_DOMAIN') || creds.megafonRestDomain || store.config.megafon.restDomain || '',
      megafonRestToken: getEnvValue('MEGAFON_REST_TOKEN') || creds.megafonRestToken || store.config.megafon.restToken || '',
      megafonCrmToken: getEnvValue('MEGAFON_CRM_TOKEN') || creds.megafonCrmToken || store.config.megafon.crmToken || '',
      megafonRestPollingPeriod: store.config.megafon.restPollingPeriod || 'today',
      megafonLkLogin: getEnvValue('MEGAFON_LK_LOGIN') || creds.megafonLkLogin || store.config.megafon.lkLogin || '',
      megafonLkPassword: getEnvValue('MEGAFON_LK_PASSWORD') || creds.megafonLkPassword || store.config.megafon.lkPassword || '',
      megafonWebhookUrl: store.config.megafon.webhookUrl || '/api/calls/webhook',
      megafonAutoImport: store.config.megafon.autoImport !== false,
      megafonPollingEnabled: !!store.config.megafon.pollingEnabled,
      megafonPollingIntervalMinutes: store.config.megafon.pollingIntervalMinutes || 15,
      megafonLastPollingTime: store.config.megafon.lastPollingTime || '',
      megafonLastCommunicationId: store.config.megafon.lastCommunicationId || '',
      megafonLastPollingError: store.config.megafon.lastPollingError || '',
      megafonLastPollingErrorClass: store.config.megafon.lastPollingErrorClass || '',
      megafonLastPollingErrorAt: store.config.megafon.lastPollingErrorAt || '',

      // VK
      vkToken: getEnvValue('VK_TOKEN') || creds.vkToken || store.config.vk.token || '',
      vkChatId: getEnvValue('VK_CHAT_ID') || creds.vkChatId || store.config.vk.chatId || '',
      vkTemplate: store.config.vk.template || '',
      vkEnabled: !!store.config.vk.enabled,
      vkDailyReportEnabled: store.config.vk.dailyReportEnabled !== false,
      vkDailyReportTime: normalizeDailyReportTime(
        store.config.vk.dailyReportTime || getEnvValue('VK_DAILY_REPORT_TIME') || '21:05'
      ),
      vkLastDailyReportDate: store.config.vk.lastDailyReportDate || '',
      vkLastDailyReportSentAt: store.config.vk.lastDailyReportSentAt || '',
      vkLastDailyReportError: store.config.vk.lastDailyReportError || '',
      salonTimeZone: resolveReportTimeZone(),

      // YClients (строго чтение списка мастеров: логин, пароль + YCLIENTS_PARTNER_TOKEN)
      yclientsLogin: getEnvValue('YCLIENTS_LOGIN') || creds.yclientsLogin || store.config.yclients.login || '',
      yclientsPassword: getEnvValue('YCLIENTS_PASSWORD') || creds.yclientsPassword || store.config.yclients.password || '',
      yclientsUserToken: getEnvValue('YCLIENTS_USER_TOKEN') || creds.yclientsUserToken || store.config.yclients.userToken || '',
      yclientsPartnerToken: getEnvValue('YCLIENTS_PARTNER_TOKEN') || creds.yclientsPartnerToken || store.config.yclients.partnerToken || '',
      yclientsSalonId: getEnvValue('YCLIENTS_SALON_ID') || creds.yclientsSalonId || store.config.yclients.salonId || '',
      yclientsEnabled: !!store.config.yclients.enabled,
      yclientsReadOnly: true,

      // 152-ФЗ TTL settings (значения по умолчанию из ENV TTL_AUDIO_DAYS / TTL_TRANSCRIPT_DAYS / TTL_FULL_DELETE_DAYS)
      ttlSettings: (() => {
        const envTtl = getTtlPolicyDays();
        return store.config.ttlSettings || {
          audioDays: envTtl.audioDays,
          transcriptDays: envTtl.transcriptDays,
          fullDeleteDays: envTtl.fullDeleteDays,
          accessLogDays: 365,
        };
      })(),

      // Метаданные источников переменных окружения (без значений секретов)
      envStatus: getServerEnvStatus(),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/admin/yandex-key-upload
 * Загрузка и валидация файла authorized_key.json для сервисного аккаунта Yandex Cloud
 */
adminRouter.post('/yandex-key-upload', async (req: Request, res: Response) => {
  try {
    const { keyContent, customPath } = req.body || {};
    if (!keyContent || typeof keyContent !== 'string') {
      return res.status(400).json({ success: false, error: 'Содержимое файла ключа authorized_key.json не передано' });
    }

    let parsed: any;
    try {
      parsed = JSON.parse(keyContent.trim());
    } catch (parseErr: any) {
      return res.status(400).json({ success: false, error: `Невалидный JSON формат: ${parseErr.message}` });
    }

    if (!parsed.service_account_id || !parsed.private_key) {
      return res.status(400).json({
        success: false,
        error: 'Файл ключа должен содержать поля "service_account_id" и "private_key" (стандартный формат Yandex Cloud IAM authorized_key.json)',
      });
    }

    const store = await readStore();
    if (!store.config.credentials) store.config.credentials = {};
    const creds = store.config.credentials;

    // Determine safe target save path confined to allowed key directories
    const allowedKeyDirs = [
      path.resolve('/app/keys'),
      path.resolve(process.cwd(), 'keys'),
    ];
    const requestedPath = typeof customPath === 'string' && customPath.trim()
      ? path.resolve(customPath.trim())
      : path.resolve(creds.yandexServiceAccountKeyFile || process.env.YC_SERVICE_ACCOUNT_KEY_FILE || '/app/keys/authorized_key.json');

    const isAllowedPath = allowedKeyDirs.some(
      (baseDir) => requestedPath.startsWith(baseDir + path.sep) && path.extname(requestedPath).toLowerCase() === '.json'
    );
    let targetFile = isAllowedPath ? requestedPath : path.resolve('/app/keys/authorized_key.json');

    try {
      const dir = path.dirname(targetFile);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(targetFile, JSON.stringify(parsed, null, 2), { mode: 0o600 });
    } catch {
      // Fallback to project keys directory
      targetFile = path.resolve(process.cwd(), 'keys', 'authorized_key.json');
      const dir = path.dirname(targetFile);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(targetFile, JSON.stringify(parsed, null, 2), { mode: 0o600 });
    }

    creds.yandexServiceAccountKeyFile = targetFile;
    creds.yandexServiceAccountKeyJson = JSON.stringify(parsed);
    creds.yandexServiceAccountId = parsed.service_account_id;

    const envPersist = persistServerEnvVars({
      YC_SERVICE_ACCOUNT_KEY_FILE: targetFile,
      YC_SERVICE_ACCOUNT_KEY_JSON: creds.yandexServiceAccountKeyJson,
      YC_SERVICE_ACCOUNT_ID: parsed.service_account_id,
    });

    invalidateAuthorizedKeyCache();
    await writeStore(store);

    await logAccess(
      getCurrentUser(req)?.name || 'admin',
      'write',
      `Загружен authorized_key.json (SA: ${parsed.service_account_id}) в ${targetFile}`,
      req.ip || '127.0.0.1'
    );

    res.json({
      success: true,
      message: 'Файл authorized_key.json успешно загружен, проверен и сохранён в переменных окружения сервера',
      serviceAccountId: parsed.service_account_id,
      keyId: parsed.id,
      filePath: targetFile,
      keyInfo: getAuthorizedKeyInfo(),
      persistedEnvKeys: envPersist.savedKeys,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: `Ошибка сохранения ключа: ${err.message}` });
  }
});

/**
 * POST /api/admin/credentials
 * Сохраняет обновленные токены, ключи и системные параметры в зашифрованное хранилище.
 */
adminRouter.post('/credentials', async (req: Request, res: Response) => {
  try {
    const store = await readStore();
    const body = req.body || {};

    if (!store.config.credentials) {
      store.config.credentials = {};
    }

    const creds = store.config.credentials;
    const envUpdates: Record<string, string> = {};

    // 1. GigaChat
    if (body.gigachatAuthKey !== undefined) {
      creds.gigachatAuthKey = String(body.gigachatAuthKey).trim();
      envUpdates.GIGACHAT_AUTH_KEY = creds.gigachatAuthKey;
      invalidateGigaChatTokenCache();
    }
    if (body.gigachatScope !== undefined) {
      creds.gigachatScope = String(body.gigachatScope).trim();
      envUpdates.GIGACHAT_SCOPE = creds.gigachatScope;
      invalidateGigaChatTokenCache();
    }
    if (body.gigachatModel) {
      const validModels: GigaChatModel[] = ['GigaChat:Lite', 'GigaChat:Pro', 'GigaChat:Max', 'GigaChat:Ultra'];
      if (validModels.includes(body.gigachatModel)) {
        creds.gigachatModel = body.gigachatModel;
        store.config.default_gigachat_model = body.gigachatModel;
        store.config.activeModel = body.gigachatModel;
        envUpdates.GIGACHAT_MODEL = body.gigachatModel;
      }
    }
    if (body.customSystemPrompt !== undefined) {
      const cleanPrompt = String(body.customSystemPrompt).trim();
      creds.customSystemPrompt = cleanPrompt;
      store.config.customSystemPrompt = cleanPrompt;
    }

    // 2. Yandex SpeechKit
    if (body.yandexApiKey !== undefined) {
      creds.yandexApiKey = String(body.yandexApiKey).trim();
      envUpdates.YC_API_KEY = creds.yandexApiKey;
    }
    if (body.yandexFolderId !== undefined) {
      creds.yandexFolderId = String(body.yandexFolderId).trim();
      envUpdates.YC_FOLDER_ID = creds.yandexFolderId;
    }
    if (body.yandexServiceAccountId !== undefined) {
      creds.yandexServiceAccountId = String(body.yandexServiceAccountId).trim();
      envUpdates.YC_SERVICE_ACCOUNT_ID = creds.yandexServiceAccountId;
      invalidateAuthorizedKeyCache();
    }
    if (body.yandexServiceAccountKeyFile !== undefined) {
      creds.yandexServiceAccountKeyFile = String(body.yandexServiceAccountKeyFile).trim();
      envUpdates.YC_SERVICE_ACCOUNT_KEY_FILE = creds.yandexServiceAccountKeyFile;
      invalidateAuthorizedKeyCache();
    }
    if (body.yandexServiceAccountKeyJson !== undefined) {
      creds.yandexServiceAccountKeyJson = String(body.yandexServiceAccountKeyJson).trim();
      envUpdates.YC_SERVICE_ACCOUNT_KEY_JSON = creds.yandexServiceAccountKeyJson;
      invalidateAuthorizedKeyCache();
    }

    // 2.1. Модель транскрибации и провайдеры T-Bank VoiceKit / GigaAM v3
    if (body.transcriptionModel !== undefined) {
      const normalized = normalizeSttProvider(String(body.transcriptionModel));
      store.config.transcriptionModel = normalized;
      creds.transcriptionModel = normalized;
      envUpdates.STT_PROVIDER = normalized;
    }
    if (body.tbankApiKey !== undefined) {
      creds.tbankApiKey = String(body.tbankApiKey).trim();
      envUpdates.TBANK_VOICEKIT_API_KEY = creds.tbankApiKey;
    }
    if (body.tbankSecretKey !== undefined) {
      creds.tbankSecretKey = String(body.tbankSecretKey).trim();
      envUpdates.TBANK_VOICEKIT_SECRET_KEY = creds.tbankSecretKey;
    }
    if (body.gigaamApiUrl !== undefined) {
      const nextVariant = body.gigaamVariant !== undefined
        ? normalizeGigaamVariant(String(body.gigaamVariant))
        : creds.gigaamVariant;
      creds.gigaamApiUrl = normalizeGigaAmEndpointUrl(String(body.gigaamApiUrl), nextVariant);
      envUpdates.GIGAAM_API_URL = creds.gigaamApiUrl;
    }
    if (body.gigaamApiKey !== undefined) {
      creds.gigaamApiKey = String(body.gigaamApiKey).trim();
      envUpdates.GIGAAM_API_KEY = creds.gigaamApiKey;
    }
    if (body.gigaamVariant !== undefined) {
      creds.gigaamVariant = normalizeGigaamVariant(String(body.gigaamVariant));
      envUpdates.GIGAAM_MODEL_VARIANT = creds.gigaamVariant;
    }

    // 152-ФЗ Ключ шифрования БД и ПДн (STORE_ENCRYPTION_KEY)
    if (body.storeEncryptionKey !== undefined) {
      const keyVal = String(body.storeEncryptionKey).trim();
      if (keyVal) {
        creds.storeEncryptionKey = keyVal;
        envUpdates.STORE_ENCRYPTION_KEY = keyVal;
        setStoreEncryptionKey(keyVal);
      }
    }

    // Название салона красоты
    if (body.salonName !== undefined) {
      const cleanSalonName = resolveSalonName({
        configSalonName: String(body.salonName),
        envSalonName: getEnvValue('SALON_NAME'),
      });
      store.config.salonName = cleanSalonName;
      creds.salonName = cleanSalonName;
      envUpdates.SALON_NAME = cleanSalonName;
    }

    // 3. Yandex Object Storage (для аудиозаписей SpeechKit)
    if (body.yandexStorageBucket !== undefined) {
      creds.yandexStorageBucket = String(body.yandexStorageBucket).trim();
      envUpdates.YC_STORAGE_BUCKET = creds.yandexStorageBucket;
    }
    if (body.yandexStorageAccessKey !== undefined) {
      creds.yandexStorageAccessKey = String(body.yandexStorageAccessKey).trim();
      envUpdates.YC_STORAGE_ACCESS_KEY = creds.yandexStorageAccessKey;
    }
    if (body.yandexStorageSecretKey !== undefined) {
      creds.yandexStorageSecretKey = String(body.yandexStorageSecretKey).trim();
      envUpdates.YC_STORAGE_SECRET_KEY = creds.yandexStorageSecretKey;
    }
    if (body.yandexStorageEndpoint !== undefined) {
      creds.yandexStorageEndpoint = String(body.yandexStorageEndpoint).trim();
      envUpdates.YC_STORAGE_ENDPOINT = creds.yandexStorageEndpoint;
    }
    if (body.yandexStorageRegion !== undefined) {
      creds.yandexStorageRegion = String(body.yandexStorageRegion).trim();
      envUpdates.YC_STORAGE_REGION = creds.yandexStorageRegion;
    }

    // 4. S3 Timeweb / Внешнее хранилище (для резервной копии базы данных 152-ФЗ)
    if (body.s3Endpoint !== undefined) {
      creds.s3Endpoint = String(body.s3Endpoint).trim();
      envUpdates.S3_ENDPOINT = creds.s3Endpoint;
    }
    if (body.s3AccessKey !== undefined) {
      creds.s3AccessKey = String(body.s3AccessKey).trim();
      envUpdates.S3_ACCESS_KEY = creds.s3AccessKey;
    }
    if (body.s3SecretKey !== undefined) {
      creds.s3SecretKey = String(body.s3SecretKey).trim();
      envUpdates.S3_SECRET_KEY = creds.s3SecretKey;
    }
    if (body.s3BucketName !== undefined) {
      creds.s3BucketName = String(body.s3BucketName).trim();
      envUpdates.S3_BUCKET_NAME = creds.s3BucketName;
    }
    if (body.s3KeyPrefix !== undefined) {
      creds.s3KeyPrefix = String(body.s3KeyPrefix).trim();
      envUpdates.S3_KEY_PREFIX = creds.s3KeyPrefix;
    }
    if (body.s3Region !== undefined) {
      creds.s3Region = String(body.s3Region).trim();
      envUpdates.S3_REGION = creds.s3Region;
    }
    if (body.hallS3UploadKeyId !== undefined) {
      creds.hallS3UploadKeyId = String(body.hallS3UploadKeyId).trim();
      envUpdates.HALL_S3_UPLOAD_KEY_ID = creds.hallS3UploadKeyId;
    }
    if (body.hallS3UploadSecretKey !== undefined) {
      const secretVal = String(body.hallS3UploadSecretKey).trim();
      if (secretVal) {
        creds.hallS3UploadSecretKey = secretVal;
        envUpdates.HALL_S3_UPLOAD_SECRET_KEY = secretVal;
      }
    }
    if (body.hallInboxPrefix !== undefined) {
      creds.hallInboxPrefix = getHallInboxPrefix(String(body.hallInboxPrefix));
      envUpdates.HALL_INBOX_PREFIX = creds.hallInboxPrefix;
    }

    // 4. Мегафон ВАТС
    if (body.megafonApiVersion !== undefined) {
      const v = body.megafonApiVersion === 'rest_wcgp' ? 'rest_wcgp' : 'json_rpc';
      store.config.megafon.apiVersion = v;
      creds.megafonApiVersion = v;
      envUpdates.MEGAFON_API_VERSION = v;
    }
    if (body.megafonApiUrl !== undefined) {
      const rawUrl = String(body.megafonApiUrl).trim();
      if (isForbiddenLegacyMegafonUrl(rawUrl)) {
        return res.status(400).json({
          error: `Устаревший адрес ${rawUrl} не поддерживается. Используйте ${DEFAULT_MEGAFON_API_URL}.`,
        });
      }
      const normalizedUrl = normalizeMegafonApiUrl(rawUrl);
      store.config.megafon.apiUrl = normalizedUrl;
      creds.megafonApiUrl = normalizedUrl;
      envUpdates.MEGAFON_API_URL = normalizedUrl;
    }
    if (body.megafonReportId !== undefined && body.megafonReportId !== '') {
      const parsedReportId = parseMegafonReportId(body.megafonReportId);
      if (parsedReportId === null) {
        return res.status(400).json({
          error: 'report_id МегаФон должен быть положительным целым числом (например, 133186).',
        });
      }
      store.config.megafon.reportId = parsedReportId;
      creds.megafonReportId = parsedReportId;
      envUpdates.MEGAFON_REPORT_ID = String(parsedReportId);
    }
    if (body.megafonToken !== undefined) {
      creds.megafonToken = String(body.megafonToken).trim();
      store.config.megafon.token = creds.megafonToken;
      envUpdates.MEGAFON_TOKEN = creds.megafonToken;
    }
    if (body.megafonRestDomain !== undefined) {
      creds.megafonRestDomain = String(body.megafonRestDomain).trim();
      store.config.megafon.restDomain = creds.megafonRestDomain;
      envUpdates.MEGAFON_REST_DOMAIN = creds.megafonRestDomain;
    }
    if (body.megafonRestToken !== undefined) {
      creds.megafonRestToken = String(body.megafonRestToken).trim();
      store.config.megafon.restToken = creds.megafonRestToken;
      envUpdates.MEGAFON_REST_TOKEN = creds.megafonRestToken;
    }
    if (body.megafonCrmToken !== undefined) {
      creds.megafonCrmToken = String(body.megafonCrmToken).trim();
      store.config.megafon.crmToken = creds.megafonCrmToken;
      envUpdates.MEGAFON_CRM_TOKEN = creds.megafonCrmToken;
    }
    if (body.megafonRestPollingPeriod !== undefined) {
      store.config.megafon.restPollingPeriod = body.megafonRestPollingPeriod;
    }
    if (body.megafonLkLogin !== undefined) {
      creds.megafonLkLogin = String(body.megafonLkLogin).trim();
      store.config.megafon.lkLogin = creds.megafonLkLogin;
      envUpdates.MEGAFON_LK_LOGIN = creds.megafonLkLogin;
    }
    if (body.megafonLkPassword !== undefined) {
      creds.megafonLkPassword = String(body.megafonLkPassword).trim();
      store.config.megafon.lkPassword = creds.megafonLkPassword;
      envUpdates.MEGAFON_LK_PASSWORD = creds.megafonLkPassword;
    }
    if (body.megafonWebhookUrl !== undefined) store.config.megafon.webhookUrl = String(body.megafonWebhookUrl).trim();
    if (body.megafonAutoImport !== undefined) store.config.megafon.autoImport = Boolean(body.megafonAutoImport);
    if (body.megafonPollingEnabled !== undefined) {
      store.config.megafon.pollingEnabled = Boolean(body.megafonPollingEnabled);
      if (store.config.megafon.pollingEnabled) {
        store.config.megafon.active = true;
      }
    }
    if (body.megafonPollingIntervalMinutes !== undefined) {
      const parsed = parseInt(String(body.megafonPollingIntervalMinutes), 10);
      store.config.megafon.pollingIntervalMinutes = isNaN(parsed) ? 15 : Math.max(1, parsed);
    }

    // 5. VK
    if (body.vkToken !== undefined) {
      creds.vkToken = String(body.vkToken).trim();
      store.config.vk.token = creds.vkToken;
      envUpdates.VK_TOKEN = creds.vkToken;
    }
    if (body.vkChatId !== undefined) {
      creds.vkChatId = String(body.vkChatId).trim();
      store.config.vk.chatId = creds.vkChatId;
      envUpdates.VK_CHAT_ID = creds.vkChatId;
    }
    if (body.vkTemplate !== undefined) store.config.vk.template = String(body.vkTemplate);
    if (body.vkEnabled !== undefined) store.config.vk.enabled = Boolean(body.vkEnabled);
    if (body.vkDailyReportEnabled !== undefined) {
      store.config.vk.dailyReportEnabled = Boolean(body.vkDailyReportEnabled);
      envUpdates.VK_DAILY_REPORT_ENABLED = store.config.vk.dailyReportEnabled ? 'true' : 'false';
    }
    if (body.vkDailyReportTime !== undefined) {
      const normalizedTime = normalizeDailyReportTime(String(body.vkDailyReportTime));
      store.config.vk.dailyReportTime = normalizedTime;
      envUpdates.VK_DAILY_REPORT_TIME = normalizedTime;
    }

    // 6. YClients (строго чтение списка мастеров: логин, пароль + YCLIENTS_PARTNER_TOKEN)
    let yclientsUpdated = false;
    if (body.yclientsLogin !== undefined) {
      creds.yclientsLogin = String(body.yclientsLogin).trim();
      store.config.yclients.login = creds.yclientsLogin;
      envUpdates.YCLIENTS_LOGIN = creds.yclientsLogin;
      yclientsUpdated = true;
    }
    if (body.yclientsPassword !== undefined) {
      creds.yclientsPassword = String(body.yclientsPassword).trim();
      store.config.yclients.password = creds.yclientsPassword;
      envUpdates.YCLIENTS_PASSWORD = creds.yclientsPassword;
      yclientsUpdated = true;
    }
    if (body.yclientsUserToken !== undefined) {
      creds.yclientsUserToken = String(body.yclientsUserToken).trim();
      store.config.yclients.userToken = creds.yclientsUserToken;
      envUpdates.YCLIENTS_USER_TOKEN = creds.yclientsUserToken;
      yclientsUpdated = true;
    }
    if (body.yclientsPartnerToken !== undefined) {
      creds.yclientsPartnerToken = String(body.yclientsPartnerToken).trim();
      store.config.yclients.partnerToken = creds.yclientsPartnerToken;
      envUpdates.YCLIENTS_PARTNER_TOKEN = creds.yclientsPartnerToken;
      yclientsUpdated = true;
    }
    if (body.yclientsSalonId !== undefined) {
      creds.yclientsSalonId = String(body.yclientsSalonId).trim();
      store.config.yclients.salonId = creds.yclientsSalonId;
      envUpdates.YCLIENTS_SALON_ID = creds.yclientsSalonId;
      yclientsUpdated = true;
    }
    if (body.yclientsEnabled !== undefined) {
      store.config.yclients.enabled = Boolean(body.yclientsEnabled);
      yclientsUpdated = true;
    }
    store.config.yclients.readOnly = true;
    if (yclientsUpdated) {
      clearYclientsCache();
      clearCrmMastersCache();
    }

    // 7. TTL Settings
    if (body.ttlSettings) {
      const envTtl = getTtlPolicyDays();
      store.config.ttlSettings = {
        audioDays: Math.max(1, parseInt(body.ttlSettings.audioDays, 10) || envTtl.audioDays),
        transcriptDays: Math.max(1, parseInt(body.ttlSettings.transcriptDays, 10) || envTtl.transcriptDays),
        fullDeleteDays: Math.max(1, parseInt(body.ttlSettings.fullDeleteDays, 10) || envTtl.fullDeleteDays),
        accessLogDays: Math.max(1, parseInt(body.ttlSettings.accessLogDays, 10) || 365),
      };
    }

    // Сохраняем все изменённые секреты и параметры в переменные окружения на сервере (.env + process.env)
    const envPersist = persistServerEnvVars(envUpdates);

    await writeStore(store);

    await logAccess(
      getCurrentUser(req)?.name || 'Администратор',
      'write',
      `Обновлены системные токены, ключи и переменные окружения сервера (${envPersist.savedKeys.length} перем.)`,
      req.ip || '127.0.0.1'
    );

    res.json({
      success: true,
      message: 'Все токены, ключи и настройки сохранены в переменных окружения сервера и зашифрованном хранилище',
      persistedEnvKeys: envPersist.savedKeys,
      persistedEnvFiles: envPersist.persistedFiles,
      envWarnings: envPersist.warnings.length > 0 ? envPersist.warnings : undefined,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/admin/change-admin-password
 * Смена мастер-пароля администратора
 */
adminRouter.post('/change-admin-password', async (req: Request, res: Response) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Текущий и новый пароли обязательны' });
    }

    if (String(newPassword).length < 6) {
      return res.status(400).json({ error: 'Новый пароль должен быть не менее 6 символов' });
    }

    const store = await readStore();
    const users = store.users || [];
    const currentUser = getCurrentUser(req);

    // Find admin user
    const adminUser = users.find(u => u.username === (currentUser?.username || 'admin') && u.role === 'admin');
    if (!adminUser) {
      return res.status(404).json({ error: 'Пользователь-администратор не найден' });
    }

    // Verify current password against stored PBKDF2 hash
    const isCurrentValid = verifyPassword(String(currentPassword), adminUser.passwordHash, adminUser.salt);

    if (!isCurrentValid) {
      return res.status(401).json({ error: 'Неверный текущий пароль' });
    }

    // Update password hash in store and persist ADMIN_PASSWORD in server environment
    const hashed = hashPassword(String(newPassword));
    adminUser.passwordHash = hashed.hash;
    adminUser.salt = hashed.salt;

    if (!store.config.credentials) store.config.credentials = {};
    store.config.credentials.adminPasswordHash = hashed.hash;
    store.config.credentials.adminPasswordSalt = hashed.salt;

    persistServerEnvVars({ ADMIN_PASSWORD: String(newPassword) });
    await writeStore(store);

    await logAccess(
      adminUser.name,
      'write',
      'Пароль администратора успешно изменен и сохранён в переменных сервера',
      req.ip || '127.0.0.1'
    );

    res.json({ success: true, message: 'Пароль администратора успешно обновлен и сохранён в переменных сервера' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/admin/test/gigachat
 * Тестирование подключения к Сбер GigaChat с переданным или сохраненным ключом
 */
adminRouter.post('/test/gigachat', async (req: Request, res: Response) => {
  try {
    const store = await readStore();
    const authKey = req.body.authKey || store.config.credentials?.gigachatAuthKey || process.env.GIGACHAT_AUTH_KEY;
    const scope = req.body.scope || store.config.credentials?.gigachatScope || process.env.GIGACHAT_SCOPE || 'GIGACHAT_API_PERS';

    if (!authKey) {
      return res.status(400).json({ success: false, error: 'Ключ авторизации GigaChat не указан' });
    }

    const formattedAuth = authKey.startsWith('Basic ') || authKey.startsWith('Bearer ')
      ? authKey
      : `Basic ${authKey}`;

    const authRes = await axios.post(
      'https://ngw.devices.sberbank.ru:9443/api/v2/oauth',
      `scope=${encodeURIComponent(scope)}`,
      {
        headers: {
          Authorization: formattedAuth,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          RqUID: randomUUID(),
        },
        timeout: 15000,
      }
    );

    if (authRes.data && authRes.data.access_token) {
      return res.json({
        success: true,
        message: 'Соединение с GigaChat успешно установлено. Токен получен.',
        expiresAt: authRes.data.expires_at ? new Date(authRes.data.expires_at).toLocaleString('ru-RU') : 'через 30 минут',
      });
    }

    res.status(400).json({ success: false, error: 'Не удалось получить токен GigaChat' });
  } catch (err: any) {
    res.status(400).json({
      success: false,
      error: `Ошибка подключения к GigaChat: ${err.response?.data?.message || err.message}`,
    });
  }
});

/**
 * POST /api/admin/test/yandex
 * Проверка ключей и авторизации Yandex Cloud (SpeechKit)
 */
adminRouter.post('/test/yandex', async (req: Request, res: Response) => {
  try {
    const store = await readStore();
    const creds = store.config.credentials || {};
    const apiKey = req.body.apiKey !== undefined && req.body.apiKey !== ''
      ? req.body.apiKey
      : (creds.yandexApiKey || process.env.YC_API_KEY);
    const folderId = req.body.folderId !== undefined && req.body.folderId !== ''
      ? req.body.folderId
      : (creds.yandexFolderId || process.env.YC_FOLDER_ID);

    const testRes = await testYandexSpeechKit(apiKey, folderId);
    return res.json(testRes);
  } catch (err: any) {
    return res.status(400).json({
      success: false,
      error: `Ошибка проверки SpeechKit: ${err.message}`,
    });
  }
});

/**
 * POST /api/admin/test/tbank
 * Проверка ключей и JWT-авторизации T-Bank VoiceKit
 */
adminRouter.post('/test/tbank', async (req: Request, res: Response) => {
  try {
    const store = await readStore();
    const creds = store.config.credentials || {};
    const apiKey = req.body.apiKey !== undefined && req.body.apiKey !== ''
      ? String(req.body.apiKey).trim()
      : (creds.tbankApiKey || process.env.TBANK_VOICEKIT_API_KEY);
    const secretKey = req.body.secretKey !== undefined && req.body.secretKey !== ''
      ? String(req.body.secretKey).trim()
      : (creds.tbankSecretKey || process.env.TBANK_VOICEKIT_SECRET_KEY);

    const testRes = await testTbankVoiceKitConnection(apiKey, secretKey);
    return res.json(testRes);
  } catch (err: any) {
    return res.status(400).json({
      success: false,
      error: err.message || 'Ошибка проверки T-Bank VoiceKit',
    });
  }
});

/**
 * POST /api/admin/test/gigaam
 * Проверка доступности сервера инференса GigaAM v3
 */
adminRouter.post('/test/gigaam', async (req: Request, res: Response) => {
  try {
    const store = await readStore();
    const creds = store.config.credentials || {};
    const variant = req.body.variant || creds.gigaamVariant || process.env.GIGAAM_MODEL_VARIANT;
    const rawApiUrl = req.body.apiUrl !== undefined && req.body.apiUrl !== ''
      ? String(req.body.apiUrl).trim()
      : (creds.gigaamApiUrl || process.env.GIGAAM_API_URL || '');
    const apiUrl = normalizeGigaAmEndpointUrl(rawApiUrl, variant);
    const apiKey = req.body.apiKey !== undefined && req.body.apiKey !== ''
      ? String(req.body.apiKey).trim()
      : (creds.gigaamApiKey || process.env.GIGAAM_API_KEY);

    const testRes = await testGigaAmConnection(apiUrl, apiKey, variant);
    return res.json(testRes);
  } catch (err: any) {
    return res.status(400).json({
      success: false,
      error: err.message || 'Ошибка проверки сервера GigaAM v3',
    });
  }
});

/**
 * POST /api/admin/test/yandex-storage
 * Тестирование подключения к бакету Yandex Object Storage (для аудиозаписей SpeechKit)
 */
adminRouter.post('/test/yandex-storage', async (req: Request, res: Response) => {
  try {
    const store = await readStore();
    const creds = store.config.credentials || {};

    const endpoint = req.body.endpoint || creds.yandexStorageEndpoint || process.env.YC_STORAGE_ENDPOINT || 'https://storage.yandexcloud.net';
    const accessKeyId = req.body.accessKey || creds.yandexStorageAccessKey || process.env.YC_STORAGE_ACCESS_KEY || process.env.YC_S3_KEY_ID;
    const secretAccessKey = req.body.secretKey || creds.yandexStorageSecretKey || process.env.YC_STORAGE_SECRET_KEY || process.env.YC_S3_SECRET_KEY;
    const bucket = req.body.bucket || creds.yandexStorageBucket || process.env.YC_STORAGE_BUCKET;
    const region = req.body.region || creds.yandexStorageRegion || process.env.YC_STORAGE_REGION || 'ru-central1';

    if (!endpoint || !accessKeyId || !secretAccessKey || !bucket) {
      return res.status(400).json({
        success: false,
        error: 'Не все параметры Yandex Storage заполнены (Имя бакета, Access Key ID, Secret Key)',
      });
    }

    const s3 = new S3Client({
      region,
      endpoint,
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle: true,
      requestHandler: new NodeHttpHandler({
        connectionTimeout: 10000,
        requestTimeout: 30000,
      }),
    });

    await s3.send(new HeadBucketCommand({ Bucket: bucket }));

    res.json({
      success: true,
      message: `Бакет Yandex Object Storage "${bucket}" на ${endpoint} успешно подтверждён`,
    });
  } catch (err: any) {
    res.status(400).json({
      success: false,
      error: `Ошибка проверки Yandex Storage: ${err.message}`,
    });
  }
});

/**
 * POST /api/admin/test/s3
 * Тестирование подключения к S3 бакету Timeweb (для резервной копии БД)
 */
adminRouter.post('/test/s3', async (req: Request, res: Response) => {
  try {
    const store = await readStore();
    const creds = store.config.credentials || {};

    const endpoint = req.body.endpoint || creds.s3Endpoint || process.env.S3_ENDPOINT || 'https://s3.timeweb.cloud';
    const accessKeyId = req.body.accessKey || creds.s3AccessKey || process.env.S3_ACCESS_KEY;
    const secretAccessKey = req.body.secretKey || creds.s3SecretKey || process.env.S3_SECRET_KEY;
    const bucket = req.body.bucket || creds.s3BucketName || process.env.S3_BUCKET_NAME;
    const region = req.body.region || creds.s3Region || process.env.S3_REGION || 'ru-1';

    if (!endpoint || !accessKeyId || !secretAccessKey || !bucket) {
      return res.status(400).json({
        success: false,
        error: 'Не все параметры Timeweb S3 заполнены (Endpoint, Access Key, Secret Key, Bucket)',
      });
    }

    const s3 = new S3Client({
      region,
      endpoint,
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle: true,
      requestHandler: new NodeHttpHandler({
        connectionTimeout: 10000,
        requestTimeout: 30000,
      }),
    });

    await s3.send(new HeadBucketCommand({ Bucket: bucket }));

    res.json({
      success: true,
      message: `Подключение к S3 бакету "${bucket}" на ${endpoint} успешно подтверждено`,
    });
  } catch (err: any) {
    res.status(400).json({
      success: false,
      error: `Ошибка проверки S3: ${err.message}`,
    });
  }
});

/**
 * POST /api/admin/test/vk
 * Тестирование отправки тестового сообщения в VK
 */
adminRouter.post('/test/vk', async (req: Request, res: Response) => {
  try {
    const store = await readStore();
    const token = req.body.token || store.config.credentials?.vkToken || store.config.vk.token || process.env.VK_TOKEN;
    const chatId = req.body.chatId || store.config.credentials?.vkChatId || store.config.vk.chatId || process.env.VK_CHAT_ID;

    if (!token || !chatId) {
      return res.status(400).json({ success: false, error: 'Токен VK или ID чата не указаны' });
    }

    const currentSalon = resolveSalonName({
      envSalonName: getEnvValue('SALON_NAME'),
      configSalonName: store.config.salonName,
      credentialsSalonName: store.config.credentials?.salonName,
    });
    const message = `🔔 [${currentSalon} Тест] Проверка интеграции уведомлений аналитики звонков салона красоты «${currentSalon}» (${new Date().toLocaleString('ru-RU')})`;
    const params = new URLSearchParams();
    params.append('v', '5.131');
    params.append('access_token', token);
    params.append('random_id', String(Date.now()));
    params.append('message', message);

    const parsedChatId = parseInt(chatId, 10);
    if (!isNaN(parsedChatId) && parsedChatId > 2000000000) {
      params.append('peer_id', String(parsedChatId));
    } else {
      params.append('peer_id', chatId);
    }

    const response = await axios.post('https://api.vk.com/method/messages.send', params, { timeout: 10000 });
    if (response.data && response.data.error) {
      return res.status(400).json({
        success: false,
        error: `VK API Ошибка: ${response.data.error.error_msg || JSON.stringify(response.data.error)}`,
      });
    }

    res.json({ success: true, message: 'Тестовое уведомление успешно отправлено в ВКонтакте' });
  } catch (err: any) {
    res.status(400).json({ success: false, error: `Ошибка отправки в VK: ${err.message}` });
  }
});

/**
 * POST /api/admin/test/yclients
 * Проверка подключения к YClients в режиме «только чтение» (логин + пароль + YCLIENTS_PARTNER_TOKEN)
 * и получение актуального списка мастеров салона. Запись в YClients не производится.
 */
adminRouter.post('/test/yclients', async (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const result = await testYclientsReadOnlyConnection({
      login: typeof body.login === 'string' ? body.login : undefined,
      password: typeof body.password === 'string' ? body.password : undefined,
      partnerToken: typeof body.partnerToken === 'string' ? body.partnerToken : undefined,
      salonId: typeof body.salonId === 'string' ? body.salonId : undefined,
    });

    if (!result.success) {
      return res.status(400).json(result);
    }

    res.json(result);
  } catch (err: any) {
    res.status(400).json({
      success: false,
      readOnly: true,
      error: err?.message || 'Ошибка проверки чтения мастеров YClients',
    });
  }
});

/**
 * GET /api/admin/yclients/masters
 * Возвращает список активных мастеров салона из YClients (строго чтение) и сохраняет его в БД.
 */
adminRouter.get('/yclients/masters', async (req: Request, res: Response) => {
  try {
    const bypassCache = req.query.refresh === 'true';
    const masters = await fetchYclientsMasters({
      bypassCache,
      ignoreEnabledFlag: true,
    });
    if (masters.length > 0) {
      const store = await readStore();
      if (!store.config.yclients) {
        store.config.yclients = { partnerToken: '', salonId: '', enabled: false, readOnly: true };
      }
      const tz = resolveReportTimeZone();
      store.config.yclients.syncedMasters = masters;
      store.config.yclients.lastMastersSyncDate = getLocalDateParts(new Date(), tz).dateStr;
      store.config.yclients.lastMastersSyncAt = new Date().toISOString();
      store.config.yclients.lastMastersSyncError = '';
      await writeStore(store);
      clearCrmMastersCache();
    }
    res.json({
      success: true,
      readOnly: true,
      count: masters.length,
      masters,
      syncStatus: getYclientsMastersSyncStatus(),
    });
  } catch (err: any) {
    res.status(400).json({
      success: false,
      readOnly: true,
      error: err?.message || 'Не удалось загрузить список мастеров из YClients',
      syncStatus: getYclientsMastersSyncStatus(),
    });
  }
});

/**
 * POST /api/admin/yclients/sync-masters
 * Принудительно обновляет сохранённый список мастеров из YClients (аналог ежедневной синхронизации в 08:00).
 */
adminRouter.post('/yclients/sync-masters', async (req: Request, res: Response) => {
  try {
    const masters = await fetchYclientsMasters({
      bypassCache: true,
      ignoreEnabledFlag: true,
    });
    const store = await readStore();
    if (!store.config.yclients) {
      store.config.yclients = { partnerToken: '', salonId: '', enabled: false, readOnly: true };
    }
    const tz = resolveReportTimeZone();
    if (masters.length > 0) {
      store.config.yclients.syncedMasters = masters;
    }
    store.config.yclients.lastMastersSyncDate = getLocalDateParts(new Date(), tz).dateStr;
    store.config.yclients.lastMastersSyncAt = new Date().toISOString();
    store.config.yclients.lastMastersSyncError = '';
    await writeStore(store);
    clearCrmMastersCache();

    await logAccess(
      getCurrentUser(req)?.name || 'admin',
      'write',
      `Принудительная синхронизация списка мастеров из YClients (${masters.length} мастеров)`,
      req.ip || '127.0.0.1'
    );

    res.json({
      success: true,
      readOnly: true,
      count: masters.length,
      masters,
      syncStatus: getYclientsMastersSyncStatus(),
    });
  } catch (err: any) {
    res.status(400).json({
      success: false,
      readOnly: true,
      error: err?.message || 'Не удалось синхронизировать список мастеров из YClients',
      syncStatus: getYclientsMastersSyncStatus(),
    });
  }
});

/**
 * GET /api/admin/cleanup-settings
 * Получение текущих настроек автоочистки логов и временных файлов (152-ФЗ)
 */
adminRouter.get('/cleanup-settings', async (req: Request, res: Response) => {
  try {
    const store = await readStore();
    const config: AutoCleanupSettings = store.config.autoCleanup || {
      enabled: true,
      logRetentionDays: 30,
      tempFilesRetentionDays: 30,
      autoRunDaily: true,
      archiveCallsToS3: true,
      archiveOlderThanDays: 30,
      deleteLocalAfterArchive: false
    };

    const retentionDays = config.tempFilesRetentionDays || 30;
    const tempReport = scanTempFiles(retentionDays);

    const now = Date.now();
    const logCutoff = now - (config.logRetentionDays || 30) * 86400000;
    const logsTotal = Array.isArray(store.logs) ? store.logs.length : 0;
    const logsOlderThanRetention = Array.isArray(store.logs) 
      ? store.logs.filter((l: LogEntry) => new Date(l.timestamp).getTime() < logCutoff).length 
      : 0;
    const accessLogsTotal = Array.isArray(store.access_log) ? store.access_log.length : 0;

    let archiveStatus = null;
    try {
      archiveStatus = await getS3ArchiveStatus();
    } catch (e: any) {
      console.warn('[Admin] Failed to get S3 archive status:', e.message);
    }

    res.json({
      settings: config,
      currentStats: {
        logsTotal,
        logsOlderThanRetention,
        accessLogsTotal,
        tempFilesTotal: tempReport.totalFiles,
        tempFilesBytes: tempReport.totalBytes,
        tempFilesOlderThanRetention: tempReport.olderThanDaysFiles,
        tempBytesOlderThanRetention: tempReport.olderThanDaysBytes,
        scannedDirs: tempReport.scannedDirs
      },
      archiveStatus
    });
  } catch (err: any) {
    res.status(500).json({ error: `Ошибка получения настроек автоочистки: ${err.message}` });
  }
});

/**
 * POST /api/admin/cleanup-settings
 * Сохранение настроек автоочистки логов и временных файлов
 */
adminRouter.post('/cleanup-settings', async (req: Request, res: Response) => {
  try {
    const store = await readStore();
    const body = req.body || {};

    const enabled = body.enabled !== false;
    const logRetentionDays = Math.max(1, Math.min(365, parseInt(String(body.logRetentionDays || 30), 10) || 30));
    const tempFilesRetentionDays = Math.max(1, Math.min(365, parseInt(String(body.tempFilesRetentionDays || 30), 10) || 30));
    const autoRunDaily = body.autoRunDaily !== false;
    const archiveCallsToS3 = body.archiveCallsToS3 !== false;
    const archiveOlderThanDays = Math.max(1, Math.min(365, parseInt(String(body.archiveOlderThanDays || body.logRetentionDays || 30), 10) || 30));
    const deleteLocalAfterArchive = !!body.deleteLocalAfterArchive;

    store.config.autoCleanup = {
      ...(store.config.autoCleanup || {}),
      enabled,
      logRetentionDays,
      tempFilesRetentionDays,
      autoRunDaily,
      archiveCallsToS3,
      archiveOlderThanDays,
      deleteLocalAfterArchive
    };

    await writeStore(store);

    await logAccess(
      getCurrentUser(req)?.name || 'admin',
      'write',
      'Обновлены параметры автоочистки и S3-архивации 152-ФЗ',
      req.ip || '127.0.0.1'
    );

    res.json({
      success: true,
      message: 'Настройки автоочистки и S3-архивации (152-ФЗ) успешно сохранены',
      settings: store.config.autoCleanup
    });
  } catch (err: any) {
    res.status(500).json({ error: `Ошибка сохранения настроек автоочистки: ${err.message}` });
  }
});

/**
 * POST /api/admin/cleanup/run
 * Принудительное выполнение очистки логов, временных файлов и данных 152-ФЗ прямо сейчас
 */
adminRouter.post('/cleanup/run', async (req: Request, res: Response) => {
  try {
    const stats = await runCleanupNow();
    await logAccess(
      getCurrentUser(req)?.name || 'admin',
      'delete',
      'Запущена регламентная очистка данных 152-ФЗ (логи, файлы и S3-архивация)',
      req.ip || '127.0.0.1'
    );

    res.json({
      success: true,
      message: 'Регламентная очистка данных 152-ФЗ успешно выполнена',
      stats
    });
  } catch (err: any) {
    res.status(500).json({ error: `Ошибка выполнения очистки: ${err.message}` });
  }
});

/**
 * POST /api/admin/archive/run
 * Ручной запуск архивации звонков старше TTL_LOG_DAYS дней в S3 хранилище (152-ФЗ)
 */
adminRouter.post('/archive/run', async (req: Request, res: Response) => {
  try {
    const { retentionDays, deleteLocalAfterArchive, forceAllOlder } = req.body || {};
    const daysNum = retentionDays !== undefined ? parseInt(String(retentionDays), 10) : undefined;
    const result = await archiveCallsToS3(daysNum, {
      deleteLocalAfterArchive: !!deleteLocalAfterArchive,
      forceAllOlder: !!forceAllOlder
    });

    if (result.success && result.archivedCount > 0) {
      await logAccess(
        getCurrentUser(req)?.name || 'admin',
        'write',
        `Архивация в S3: выгружено ${result.archivedCount} звонков в ${result.s3Key} (152-ФЗ)`,
        req.ip || '127.0.0.1'
      );
    }

    res.json({
      success: result.success,
      result,
      message: result.message,
      error: result.error
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: `Ошибка при архивации в S3: ${err.message}` });
  }
});

/**
 * GET /api/admin/archive/status
 * Статус архивации звонков и проверка подключения к S3
 */
adminRouter.get('/archive/status', async (req: Request, res: Response) => {
  try {
    const status = await getS3ArchiveStatus();
    res.json(status);
  } catch (err: any) {
    res.status(500).json({ error: `Ошибка получения статуса архивации S3: ${err.message}` });
  }
});

/**
 * GET /api/admin/archive/list
 * Список архивных батчей звонков в S3
 */
adminRouter.get('/archive/list', async (req: Request, res: Response) => {
  try {
    const archives = await listS3Archives();
    res.json({ success: true, archives });
  } catch (err: any) {
    res.status(500).json({ error: `Ошибка получения списка архивов S3: ${err.message}` });
  }
});

/**
 * GET /api/admin/default-system-prompt
 * Возвращает эталонный заводской системный промпт для текущего салона с динамическим списком мастеров из YClients
 */
adminRouter.get('/default-system-prompt', async (_req: Request, res: Response) => {
  try {
    const store = await readStore();
    const salon = resolveSalonName({
      envSalonName: getEnvValue('SALON_NAME'),
      configSalonName: store.config.salonName,
      credentialsSalonName: store.config.credentials?.salonName,
    });
    const { list: crmMasters, source: mastersSource } = await getCrmMastersWithSource();
    const defaultPrompt = getDefaultSystemPrompt(salon, crmMasters);
    res.json({
      success: true,
      defaultSystemPrompt: defaultPrompt,
      mastersSource,
      mastersCount: crmMasters.length,
      yclientsMastersSync: getYclientsMastersSyncStatus(),
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/admin/reset-system-prompt
 * Сбрасывает пользовательский системный промпт до заводского
 */
adminRouter.post('/reset-system-prompt', async (req: Request, res: Response) => {
  try {
    const store = await readStore();
    store.config.customSystemPrompt = '';
    if (store.config.credentials) {
      store.config.credentials.customSystemPrompt = '';
    }
    await writeStore(store);
    const salon = resolveSalonName({
      envSalonName: getEnvValue('SALON_NAME'),
      configSalonName: store.config.salonName,
      credentialsSalonName: store.config.credentials?.salonName,
    });
    const { list: crmMasters } = await getCrmMastersWithSource();
    const defaultPrompt = getDefaultSystemPrompt(salon, crmMasters);
    await logAccess(
      getCurrentUser(req)?.name || 'admin',
      'write',
      'Системный промпт ИИ (GigaChat) сброшен к заводскому значению по умолчанию',
      req.ip || '127.0.0.1'
    );
    res.json({ success: true, message: 'Системный промпт успешно сброшен к заводскому значению', defaultSystemPrompt: defaultPrompt });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/admin/staff-performance
 * Аналитика работы администраторов ресепшена по имени, которым они представляются в начале разговора
 * (независимо от номера/линии АТС, на которой работают разные администраторы).
 */
adminRouter.get('/staff-performance', async (req: Request, res: Response) => {
  try {
    const { period = 'all', startDate, endDate } = req.query;
    const store = await readStore();
    const allCalls = store.calls || [];

    const report = buildStaffPerformanceReport(allCalls, {
      period: String(period || 'all'),
      startDate: startDate ? String(startDate) : undefined,
      endDate: endDate ? String(endDate) : undefined,
    });

    res.json(report);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/admin/audit-log
 * Журнал аудита действий администраторов (смена паролей, настройки, удаление записей, управление доступом)
 */
adminRouter.get('/audit-log', async (req: Request, res: Response) => {
  try {
    const store = await readStore();
    const rawLogs: any[] = store.access_log || [];

    // Ensure all logs have normalized categories and IDs
    const normalizedLogs = rawLogs.map((entry, idx) => {
      let category = entry.category;
      if (!category) {
        const text = `${entry.resource || ''} ${entry.details || ''}`.toLowerCase();
        if (text.includes('парол')) category = 'password';
        else if (text.includes('токен') || text.includes('настройк') || text.includes('ключ') || text.includes('интеграц') || text.includes('очистк')) category = 'settings';
        else if (entry.action === 'delete' || text.includes('удал')) category = 'delete';
        else if (text.includes('пользовател') || text.includes('ресепш') || text.includes('учетн')) category = 'user_management';
        else if (text.includes('согласи') || entry.action === 'consent_grant' || entry.action === 'consent_revoke') category = 'consent';
        else if (text.includes('звонк') || text.includes('звонок')) category = 'call';
        else category = 'system';
      }

      return {
        id: entry.id || `audit-${idx}-${Date.now()}`,
        timestamp: entry.timestamp,
        user: entry.user || 'Главный Администратор',
        userId: entry.userId,
        role: entry.role || (entry.user?.toLowerCase().includes('управл') ? 'manager' : 'admin'),
        action: entry.action || 'write',
        category,
        resource: entry.resource,
        ip: entry.ip || '127.0.0.1',
        details: entry.details,
      };
    });

    const categoryFilter = (req.query.category as string) || '';
    const userFilter = (req.query.user as string) || '';
    const searchFilter = ((req.query.search as string) || '').toLowerCase().trim();

    let filtered = normalizedLogs;

    if (categoryFilter && categoryFilter !== 'all') {
      filtered = filtered.filter(l => l.category === categoryFilter);
    }

    if (userFilter && userFilter !== 'all') {
      filtered = filtered.filter(l => l.user === userFilter);
    }

    if (searchFilter) {
      filtered = filtered.filter(l => 
        (l.resource && l.resource.toLowerCase().includes(searchFilter)) ||
        (l.user && l.user.toLowerCase().includes(searchFilter)) ||
        (l.details && l.details.toLowerCase().includes(searchFilter)) ||
        (l.ip && l.ip.includes(searchFilter))
      );
    }

    // Unique list of actors for filter dropdown
    const uniqueUsers = Array.from(new Set(normalizedLogs.map(l => l.user).filter(Boolean)));

    // Breakdown counts by major categories
    const stats = {
      total: normalizedLogs.length,
      passwordChanges: normalizedLogs.filter(l => l.category === 'password').length,
      settingsChanges: normalizedLogs.filter(l => l.category === 'settings').length,
      deletions: normalizedLogs.filter(l => l.category === 'delete' || l.action === 'delete').length,
      userManagement: normalizedLogs.filter(l => l.category === 'user_management').length,
      recentCount24h: normalizedLogs.filter(l => {
        try {
          return Date.now() - new Date(l.timestamp).getTime() <= 24 * 3600 * 1000;
        } catch {
          return false;
        }
      }).length,
    };

    res.json({
      success: true,
      totalCount: normalizedLogs.length,
      filteredCount: filtered.length,
      stats,
      uniqueUsers,
      logs: filtered,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/admin/audit-log/clear
 * Очистка журнала аудита (только для главного администратора с фиксацией самого факта очистки)
 */
adminRouter.post('/audit-log/clear', async (req: Request, res: Response) => {
  try {
    const store = await readStore();
    const currentUser = getCurrentUser(req);
    const adminName = currentUser?.name || 'Главный Администратор';

    const clearingEntry: any = {
      id: `acc-${Date.now()}-cleared`,
      timestamp: new Date().toISOString(),
      user: adminName,
      userId: currentUser?.id,
      role: currentUser?.role || 'admin',
      action: 'delete',
      category: 'system',
      resource: 'Журнал аудита действий администраторов очищен',
      ip: req.ip || '127.0.0.1',
      details: `Администратор ${adminName} инициировал очистку журнала аудита`,
    };

    store.access_log = [clearingEntry];
    await writeStore(store);

    res.json({
      success: true,
      message: 'Журнал аудита очищен, запись о факте очистки сохранена',
      clearingEntry,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/admin/hall-recorder-key
 * Получение метаданных отдельного write-only ключа рекордера (152-ФЗ, без раскрытия хэша/секрета)
 * и готовой Timeweb IAM-политики с правами только на s3:PutObject в hall-inbox/.
 */
adminRouter.get('/hall-recorder-key', async (_req: Request, res: Response) => {
  try {
    const store = await readStore();
    const creds = store.config.credentials || {};
    const auth = store.config.hallRecorderAuth;
    const inboxPrefix = getHallInboxPrefix(
      getEnvValue('HALL_INBOX_PREFIX') || creds.hallInboxPrefix || auth?.prefix
    );
    const bucketName = (getEnvValue('S3_BUCKET_NAME') || creds.s3BucketName || '').trim();
    const s3Endpoint = (getEnvValue('S3_ENDPOINT') || creds.s3Endpoint || 'https://s3.timeweb.cloud').trim();

    return res.json({
      configured: Boolean(auth?.enabled && auth?.keyId),
      keyInfo: auth
        ? {
            keyId: auth.keyId,
            prefix: auth.prefix,
            permissions: auth.permissions,
            enabled: auth.enabled,
            hallId: auth.hallId || '',
            deviceId: auth.deviceId || '',
            defaultHallSource: auth.defaultHallSource || 'dictaphone',
            createdAt: auth.createdAt,
            lastUsedAt: auth.lastUsedAt || null,
            uploadCount: auth.uploadCount || 0,
          }
        : null,
      s3UploadConfig: {
        bucketName,
        endpoint: s3Endpoint,
        inboxPrefix,
        hallS3UploadKeyId: (getEnvValue('HALL_S3_UPLOAD_KEY_ID') || creds.hallS3UploadKeyId || '').trim(),
        hasSecretKey: Boolean((getEnvValue('HALL_S3_UPLOAD_SECRET_KEY') || creds.hallS3UploadSecretKey || '').trim()),
      },
      iamPolicyJson: buildTimewebHallInboxIamPolicy(bucketName, inboxPrefix, auth?.deviceId),
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/admin/hall-recorder-key/issue
 * Генерация / ротация отдельного write-only ключа телефона-рекордера (152-ФЗ).
 * Открытый секрет возвращается ровно один раз при выпуске.
 */
adminRouter.post('/hall-recorder-key/issue', async (req: Request, res: Response) => {
  try {
    const store = await readStore();
    const currentUser = getCurrentUser(req);
    const inboxPrefix = getHallInboxPrefix(
      typeof req.body?.prefix === 'string' && req.body.prefix.trim()
        ? req.body.prefix
        : getEnvValue('HALL_INBOX_PREFIX') || store.config.credentials?.hallInboxPrefix
    );
    const hallId = typeof req.body?.hallId === 'string' ? req.body.hallId.trim() : undefined;
    const deviceId = typeof req.body?.deviceId === 'string' ? req.body.deviceId.trim() : undefined;
    const defaultHallSource =
      typeof req.body?.defaultHallSource === 'string'
        ? normalizeHallSource(req.body.defaultHallSource)
        : 'dictaphone';

    const { config, plainKeyId, plainSecretKey } = generateHallRecorderKeyPair({
      hallId,
      deviceId,
      defaultHallSource,
      inboxPrefix,
    });

    store.config.hallRecorderAuth = config;
    if (!Array.isArray(store.logs)) store.logs = [];
    store.logs.unshift({
      id: `log-hall-key-${Date.now()}`,
      timestamp: new Date().toISOString(),
      type: 'success',
      module: 'hall',
      message: `[152-ФЗ] Выдан новый write-only ключ рекордера (keyId=${plainKeyId}, prefix=${config.prefix}, s3:PutObject).`,
      details: `Выдал: ${currentUser?.username || 'admin'}, hallId=${hallId || '—'}, deviceId=${deviceId || '—'}`,
    });
    if (store.logs.length > 500) store.logs = store.logs.slice(0, 500);

    await writeStore(store);

    await logAccess(
      currentUser?.username || 'Главный Администратор',
      'write',
      'Выдача write-only ключа рекордера зала (152-ФЗ)',
      req.ip || '127.0.0.1',
      {
        category: 'settings',
        role: currentUser?.role || 'admin',
        userId: currentUser?.id,
        details: `keyId=${plainKeyId}, prefix=${config.prefix}`,
      }
    );

    return res.json({
      success: true,
      plainKeyId,
      plainSecretKey,
      prefix: config.prefix,
      permissions: config.permissions,
      endpointPath: '/api/hall/recorder/upload',
      keyInfo: {
        keyId: config.keyId,
        prefix: config.prefix,
        permissions: config.permissions,
        enabled: config.enabled,
        hallId: config.hallId || '',
        deviceId: config.deviceId || '',
        defaultHallSource: config.defaultHallSource || 'dictaphone',
        createdAt: config.createdAt,
        lastUsedAt: null,
        uploadCount: 0,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/admin/hall-recorder-key/save-s3
 * Сохранение S3 Access Key ID с минимальными правами только на запись в hall-inbox/.
 */
adminRouter.post('/hall-recorder-key/save-s3', async (req: Request, res: Response) => {
  try {
    const store = await readStore();
    const currentUser = getCurrentUser(req);
    if (!store.config.credentials) store.config.credentials = {};
    const creds = store.config.credentials;
    const envUpdates: Record<string, string> = {};

    if (typeof req.body?.hallS3UploadKeyId === 'string') {
      creds.hallS3UploadKeyId = req.body.hallS3UploadKeyId.trim();
      envUpdates.HALL_S3_UPLOAD_KEY_ID = creds.hallS3UploadKeyId;
    }
    if (typeof req.body?.hallS3UploadSecretKey === 'string' && req.body.hallS3UploadSecretKey.trim()) {
      creds.hallS3UploadSecretKey = req.body.hallS3UploadSecretKey.trim();
      envUpdates.HALL_S3_UPLOAD_SECRET_KEY = creds.hallS3UploadSecretKey;
    }
    if (typeof req.body?.hallInboxPrefix === 'string' && req.body.hallInboxPrefix.trim()) {
      creds.hallInboxPrefix = getHallInboxPrefix(req.body.hallInboxPrefix);
      envUpdates.HALL_INBOX_PREFIX = creds.hallInboxPrefix;
    }

    if (!Array.isArray(store.logs)) store.logs = [];
    store.logs.unshift({
      id: `log-hall-s3-${Date.now()}`,
      timestamp: new Date().toISOString(),
      type: 'info',
      module: 'hall',
      message: `[152-ФЗ] Обновлены параметры ограниченного S3-ключа рекордера для префикса ${creds.hallInboxPrefix || getHallInboxPrefix()}.`,
      details: `keyId=${creds.hallS3UploadKeyId || '—'}`,
    });
    if (store.logs.length > 500) store.logs = store.logs.slice(0, 500);

    await writeStore(store);
    if (Object.keys(envUpdates).length > 0) {
      persistServerEnvVars(envUpdates);
    }

    await logAccess(
      currentUser?.username || 'Главный Администратор',
      'write',
      'Обновление S3-ключа загрузки hall-inbox/ (152-ФЗ)',
      req.ip || '127.0.0.1',
      {
        category: 'settings',
        role: currentUser?.role || 'admin',
        userId: currentUser?.id,
        details: `inboxPrefix=${creds.hallInboxPrefix || getHallInboxPrefix()}`,
      }
    );

    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/admin/hall-recorder-key/verify-s3-protection
 * Проверяет поддержку условной записи (If-None-Match: * -> 412) и статус версионирования
 * бакета Timeweb S3 в соответствии с единой политикой (`hallS3VersioningMode`, по умолчанию `preserve` — read-only).
 */
adminRouter.post('/hall-recorder-key/verify-s3-protection', async (req: Request, res: Response) => {
  try {
    const store = await readStore();
    const currentUser = getCurrentUser(req);
    const creds = store.config.credentials || {};
    const inboxPrefix = getHallInboxPrefix(
      getEnvValue('HALL_INBOX_PREFIX') || creds.hallInboxPrefix || store.config.hallRecorderAuth?.prefix
    );
    const s3VersionSettings = getHallS3VersionCleanupSettings(store.config);

    const pendingLogs: LogEntry[] = [];
    const probeResult = await probeAndConfigureHallBucketProtection({
      inboxPrefix,
      desiredVersioningMode: s3VersionSettings.versioningMode,
      appendLog: (type, module, message, details) => {
        pendingLogs.push({
          id: `log-s3-prot-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          timestamp: new Date().toISOString(),
          type,
          module,
          message,
          details,
        });
      },
    });

    if (pendingLogs.length > 0) {
      if (!Array.isArray(store.logs)) store.logs = [];
      for (const entry of pendingLogs) {
        store.logs.unshift(entry);
      }
      if (store.logs.length > 500) store.logs = store.logs.slice(0, 500);
      await writeStore(store);
    }

    await logAccess(
      currentUser?.username || 'Главный Администратор',
      'write',
      'Проверка защиты S3 бакета от перезаписи (If-None-Match и Versioning)',
      req.ip || '127.0.0.1',
      {
        category: 'settings',
        role: currentUser?.role || 'admin',
        userId: currentUser?.id,
        details: `conditionalWrite=${String(probeResult.conditionalWriteSupported)}, versioning=${probeResult.versioningStatus}`,
      }
    );

    return res.json(probeResult);
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Ошибка проверки S3 защиты.' });
  }
});

/**
 * DELETE /api/admin/hall-recorder-key
 * Немедленный отзыв write-only ключа рекордера.
 */
adminRouter.delete('/hall-recorder-key', async (req: Request, res: Response) => {
  try {
    const store = await readStore();
    const currentUser = getCurrentUser(req);
    const revokedKeyId = store.config.hallRecorderAuth?.keyId || 'none';
    store.config.hallRecorderAuth = undefined;

    if (!Array.isArray(store.logs)) store.logs = [];
    store.logs.unshift({
      id: `log-hall-revoke-${Date.now()}`,
      timestamp: new Date().toISOString(),
      type: 'warning',
      module: 'hall',
      message: `[152-ФЗ] Отозван write-only ключ рекордера (keyId=${revokedKeyId}).`,
      details: `Отозвал: ${currentUser?.username || 'admin'}`,
    });
    if (store.logs.length > 500) store.logs = store.logs.slice(0, 500);

    await writeStore(store);

    await logAccess(
      currentUser?.username || 'Главный Администратор',
      'delete',
      'Отзыв write-only ключа рекордера зала',
      req.ip || '127.0.0.1',
      {
        category: 'settings',
        role: currentUser?.role || 'admin',
        userId: currentUser?.id,
        details: `revokedKeyId=${revokedKeyId}`,
      }
    );

    return res.json({ success: true, revokedKeyId });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});



