/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect } from 'react';
import { 
  Key, Lock, Server, Shield, MessageCircle, Database, Cloud,
  HelpCircle, Calendar, RefreshCw, Clock, Globe, Zap, 
  CheckCircle2, AlertTriangle, Trash2, Cpu, Eye, EyeOff, Save, AlertCircle,
  Upload, FileCode, Folder, Copy, Check, FileCheck, ChevronDown, ChevronUp,
  Building2, RotateCcw, Users, PhoneCall, Radio, Sparkles, FileText, Mic, Send, BarChart3
} from 'lucide-react';
import { GigaChatModel, MegafonApiVersion, SttProvider, GigaamModelVariant } from '../../types.js';
import { DEFAULT_SALON_NAME } from '../../services/salonBranding.js';
import { S3SyncPanel } from '../S3SyncPanel.js';
import { TranscriptionModelSelector } from '../TranscriptionModelSelector.js';

interface CredentialsSettingsProps {
  authToken?: string | null;
  onConfigUpdated?: () => void;
}

export function CredentialsSettings({ authToken, onConfigUpdated }: CredentialsSettingsProps) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Field states
  const [showKeys, setShowKeys] = useState(false);

  // Название салона красоты
  const [salonName, setSalonName] = useState('');
  const [savingSalonOnly, setSavingSalonOnly] = useState(false);
  const [salonSaveSuccess, setSalonSaveSuccess] = useState<string | null>(null);

  // GigaChat
  const [gigachatAuthKey, setGigachatAuthKey] = useState('');
  const [gigachatModel, setGigachatModel] = useState<GigaChatModel>('GigaChat:Lite');
  const [gigachatScope, setGigachatScope] = useState<'GIGACHAT_API_PERS' | 'GIGACHAT_API_B2B' | 'GIGACHAT_API_CORP'>('GIGACHAT_API_PERS');
  const [testingGiga, setTestingGiga] = useState(false);
  const [gigaTestResult, setGigaTestResult] = useState<{ ok: boolean; msg: string } | null>(null);
  const [queueStatus, setQueueStatus] = useState<{ pending: number; isProcessing: boolean; totalProcessed: number } | null>(null);

  // Системный промпт ИИ (GigaChat)
  const [customSystemPrompt, setCustomSystemPrompt] = useState('');
  const [defaultSystemPrompt, setDefaultSystemPrompt] = useState('');
  const [savingPromptOnly, setSavingPromptOnly] = useState(false);
  const [promptSaveSuccess, setPromptSaveSuccess] = useState<string | null>(null);
  const [promptSaveError, setPromptSaveError] = useState<string | null>(null);

  // 152-ФЗ Шифрование (STORE_ENCRYPTION_KEY)
  const [storeEncryptionKey, setStoreEncryptionKey] = useState('');
  const [showStoreEncryptionKey, setShowStoreEncryptionKey] = useState(false);
  const [storeEncryptionKeyConfigured, setStoreEncryptionKeyConfigured] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);

  // Yandex SpeechKit & IAM Authorized Key
  const [yandexApiKey, setYandexApiKey] = useState('');
  const [yandexFolderId, setYandexFolderId] = useState('');
  const [yandexServiceAccountId, setYandexServiceAccountId] = useState('');
  const [geminiConfigured, setGeminiConfigured] = useState(false);
  const [yandexServiceAccountKeyFile, setYandexServiceAccountKeyFile] = useState('/app/keys/authorized_key.json');
  const [yandexServiceAccountKeyJson, setYandexServiceAccountKeyJson] = useState('');
  const [yandexKeyInfo, setYandexKeyInfo] = useState<{
    configured: boolean;
    serviceAccountId?: string;
    keyId?: string;
    source?: string;
    filePath?: string;
    fileSizeBytes?: number;
    lastModified?: string;
  }>({ configured: false });
  const [uploadingYandexKey, setUploadingYandexKey] = useState(false);
  const [yandexUploadResult, setYandexUploadResult] = useState<{ ok: boolean; msg: string } | null>(null);
  const [testingYandex, setTestingYandex] = useState(false);
  const [yandexTestResult, setYandexTestResult] = useState<{ ok: boolean; msg: string } | null>(null);
  const [showAdvancedYandex, setShowAdvancedYandex] = useState(false);

  // Выбор модели транскрибации речи (STT)
  const [transcriptionModel, setTranscriptionModel] = useState<SttProvider>('yandex_speechkit');
  const [yandexConfigured, setYandexConfigured] = useState(false);
  const [savingSttOnly, setSavingSttOnly] = useState(false);
  const [sttSaveMessage, setSttSaveMessage] = useState<{ ok: boolean; msg: string } | null>(null);

  // T-Bank VoiceKit (Тинькофф Облако STT)
  const [tbankApiKey, setTbankApiKey] = useState('');
  const [tbankSecretKey, setTbankSecretKey] = useState('');
  const [tbankConfigured, setTbankConfigured] = useState(false);
  const [testingTbank, setTestingTbank] = useState(false);
  const [tbankTestResult, setTbankTestResult] = useState<{ ok: boolean; msg: string } | null>(null);

  // GigaAM v3 (SaluteDevices / Sber ASR)
  const [gigaamApiUrl, setGigaamApiUrl] = useState('');

  const sanitizeGigaAmUrlClient = (raw: string) => {
    let clean = raw.trim().replace(/[/.,;:\s]+$/, '');
    if (/\/audio\/transcription$/i.test(clean)) {
      clean = clean.replace(/\/audio\/transcription$/i, '/audio/transcriptions');
    }
    if (/^https?:\/\/foundation-models\.api\.cloud\.ru(\/v1(\/audio)?)?$/i.test(clean)) {
      clean = 'https://foundation-models.api.cloud.ru/v1/audio/transcriptions';
    }
    return clean;
  };
  const [gigaamApiKey, setGigaamApiKey] = useState('');
  const [gigaamVariant, setGigaamVariant] = useState<GigaamModelVariant>('e2e_rnnt');
  const [gigaamConfigured, setGigaamConfigured] = useState(false);
  const [testingGigaam, setTestingGigaam] = useState(false);
  const [savingGigaamOnly, setSavingGigaamOnly] = useState(false);
  const [gigaamTestResult, setGigaamTestResult] = useState<{ ok: boolean; msg: string } | null>(null);

  // Yandex Object Storage (для аудиозаписей SpeechKit >= 1MB)
  const [yandexStorageBucket, setYandexStorageBucket] = useState('');
  const [yandexStorageAccessKey, setYandexStorageAccessKey] = useState('');
  const [yandexStorageSecretKey, setYandexStorageSecretKey] = useState('');
  const [yandexStorageEndpoint, setYandexStorageEndpoint] = useState('https://storage.yandexcloud.net');
  const [yandexStorageRegion, setYandexStorageRegion] = useState('ru-central1');
  const [testingYandexStorage, setTestingYandexStorage] = useState(false);
  const [yandexStorageTestResult, setYandexStorageTestResult] = useState<{ ok: boolean; msg: string } | null>(null);

  // S3 Timeweb / Резервное хранилище базы данных 152-ФЗ
  const [s3Endpoint, setS3Endpoint] = useState('https://s3.timeweb.cloud');
  const [s3AccessKey, setS3AccessKey] = useState('');
  const [s3SecretKey, setS3SecretKey] = useState('');
  const [s3BucketName, setS3BucketName] = useState('');
  const [s3KeyPrefix, setS3KeyPrefix] = useState('lik28/data/');
  const [s3Region, setS3Region] = useState('ru-1');
  const [testingS3, setTestingS3] = useState(false);
  const [s3TestResult, setS3TestResult] = useState<{ ok: boolean; msg: string } | null>(null);

  // Мегафон ВАТС
  const [megafonApiVersion, setMegafonApiVersion] = useState<MegafonApiVersion>('json_rpc');
  const [megafonApiUrl, setMegafonApiUrl] = useState('https://data-api.cp.megafon.ru/v2.0');
  const [megafonReportId, setMegafonReportId] = useState('133186');
  const [megafonLastCommunicationId, setMegafonLastCommunicationId] = useState('');
  const [megafonLastPollingError, setMegafonLastPollingError] = useState('');
  const [megafonLastPollingErrorClass, setMegafonLastPollingErrorClass] = useState('');
  const [megafonLastPollingErrorAt, setMegafonLastPollingErrorAt] = useState('');
  const [megafonToken, setMegafonToken] = useState('');
  const [megafonRestDomain, setMegafonRestDomain] = useState('');
  const [megafonRestToken, setMegafonRestToken] = useState('');
  const [megafonCrmToken, setMegafonCrmToken] = useState('');
  const [megafonRestPollingPeriod, setMegafonRestPollingPeriod] = useState<'today' | 'yesterday' | 'this_week' | 'last_week' | 'this_month' | 'last_month'>('today');
  const [megafonLkLogin, setMegafonLkLogin] = useState('');
  const [megafonLkPassword, setMegafonLkPassword] = useState('');
  const [megafonWebhookUrl, setMegafonWebhookUrl] = useState('/api/calls/webhook');
  const [megafonAutoImport, setMegafonAutoImport] = useState(true);
  const [megafonPollingEnabled, setMegafonPollingEnabled] = useState(false);
  const [megafonPollingIntervalMinutes, setMegafonPollingIntervalMinutes] = useState(15);
  const [copiedWebhook, setCopiedWebhook] = useState(false);

  // WCGP REST testing & actions
  const [testingWcgp, setTestingWcgp] = useState(false);
  const [wcgpTestResult, setWcgpTestResult] = useState<{ ok: boolean; message: string; accounts?: any[]; tip?: string } | null>(null);
  const [syncingWcgpHistory, setSyncingWcgpHistory] = useState(false);
  const [wcgpHistoryResult, setWcgpHistoryResult] = useState<string | null>(null);
  const [testCallPhone, setTestCallPhone] = useState('+79');
  const [testCallUser, setTestCallUser] = useState('');
  const [makingCall, setMakingCall] = useState(false);
  const [makeCallResult, setMakeCallResult] = useState<{ ok: boolean; message: string } | null>(null);

  // Период ручного опроса Мегафон
  const [fromDate, setFromDate] = useState(() => {
    const d = new Date(Date.now() - 12 * 3600000);
    return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  });
  const [toDate, setToDate] = useState(() => {
    const d = new Date();
    return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  });
  const [syncingPeriod, setSyncingPeriod] = useState(false);
  const [syncPeriodResult, setSyncPeriodResult] = useState<{ ok: boolean; text: string; errorClass?: string } | null>(null);

  // VK
  const [vkToken, setVkToken] = useState('');
  const [vkChatId, setVkChatId] = useState('');
  const [vkTemplate, setVkTemplate] = useState('');
  const [vkEnabled, setVkEnabled] = useState(true);
  const [vkDailyReportEnabled, setVkDailyReportEnabled] = useState(true);
  const [vkDailyReportTime, setVkDailyReportTime] = useState('21:05');
  const [vkLastDailyReportDate, setVkLastDailyReportDate] = useState('');
  const [vkLastDailyReportSentAt, setVkLastDailyReportSentAt] = useState('');
  const [vkLastDailyReportError, setVkLastDailyReportError] = useState('');
  const [salonTimeZone, setSalonTimeZone] = useState('Europe/Samara');
  const [testingVk, setTestingVk] = useState(false);
  const [vkTestResult, setVkTestResult] = useState<{ ok: boolean; msg: string } | null>(null);
  const [sendingDailyVk, setSendingDailyVk] = useState(false);
  const [dailyVkResult, setDailyVkResult] = useState<{ ok: boolean; msg: string } | null>(null);
  const [loadingDailyVkPreview, setLoadingDailyVkPreview] = useState(false);
  const [dailyVkPreview, setDailyVkPreview] = useState<string | null>(null);
  const [dailyVkDate, setDailyVkDate] = useState('');

  // YClients (строго чтение списка мастеров: логин, пароль + YCLIENTS_PARTNER_TOKEN)
  const [yclientsLogin, setYclientsLogin] = useState('');
  const [yclientsPassword, setYclientsPassword] = useState('');
  const [yclientsPartnerToken, setYclientsPartnerToken] = useState('');
  const [yclientsSalonId, setYclientsSalonId] = useState('');
  const [yclientsEnabled, setYclientsEnabled] = useState(true);
  const [testingYclients, setTestingYclients] = useState(false);
  const [yclientsTestResult, setYclientsTestResult] = useState<{ ok: boolean; msg: string; masters?: string[] } | null>(null);

  // TTL
  const [ttlAudioDays, setTtlAudioDays] = useState(14);
  const [ttlTranscriptDays, setTtlTranscriptDays] = useState(30);
  const [ttlFullDeleteDays, setTtlFullDeleteDays] = useState(90);
  const [runningCleanup, setRunningCleanup] = useState(false);
  const [cleanupResult, setCleanupResult] = useState<any | null>(null);

  const getHeaders = () => {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (authToken) h['Authorization'] = `Bearer ${authToken}`;
    return h;
  };

  const loadCredentials = async () => {
    setLoading(true);
    setSaveError(null);
    try {
      const res = await fetch('/api/admin/credentials', { headers: getHeaders() });
      if (!res.ok) throw new Error('Не удалось загрузить системные настройки');
      const data = await res.json();

      setSalonName(data.salonName || DEFAULT_SALON_NAME);
      setGigachatAuthKey(data.gigachatAuthKey || '');
      setGigachatModel(data.gigachatModel || 'GigaChat:Lite');
      if (data.gigachatScope) {
        setGigachatScope(data.gigachatScope);
      }
      setCustomSystemPrompt(data.customSystemPrompt || '');
      setDefaultSystemPrompt(data.defaultSystemPrompt || '');

      setStoreEncryptionKey(data.storeEncryptionKey || '');
      setStoreEncryptionKeyConfigured(!!data.storeEncryptionKeyConfigured);

      setYandexApiKey(data.yandexApiKey || '');
      setYandexFolderId(data.yandexFolderId || '');
      setYandexServiceAccountId(data.yandexServiceAccountId || '');
      setGeminiConfigured(!!data.geminiConfigured);
      setYandexServiceAccountKeyFile(data.yandexServiceAccountKeyFile || '/app/keys/authorized_key.json');
      setYandexServiceAccountKeyJson(data.yandexServiceAccountKeyJson || '');
      if (data.yandexKeyInfo) {
        setYandexKeyInfo(data.yandexKeyInfo);
      }
      setYandexConfigured(!!data.yandexConfigured);

      // STT / T-Bank VoiceKit / GigaAM v3
      setTranscriptionModel(data.transcriptionModel || 'yandex_speechkit');
      setTbankApiKey(data.tbankApiKey || '');
      setTbankSecretKey(data.tbankSecretKey || '');
      setTbankConfigured(!!data.tbankConfigured);
      setGigaamApiUrl(data.gigaamApiUrl || '');
      setGigaamApiKey(data.gigaamApiKey || '');
      setGigaamVariant(data.gigaamVariant || 'e2e_rnnt');
      setGigaamConfigured(!!data.gigaamConfigured);

      // Yandex Object Storage
      setYandexStorageBucket(data.yandexStorageBucket || '');
      setYandexStorageAccessKey(data.yandexStorageAccessKey || '');
      setYandexStorageSecretKey(data.yandexStorageSecretKey || '');
      setYandexStorageEndpoint(data.yandexStorageEndpoint || 'https://storage.yandexcloud.net');
      setYandexStorageRegion(data.yandexStorageRegion || 'ru-central1');

      // S3 Timeweb
      setS3Endpoint(data.s3Endpoint || 'https://s3.timeweb.cloud');
      setS3AccessKey(data.s3AccessKey || '');
      setS3SecretKey(data.s3SecretKey || '');
      setS3BucketName(data.s3BucketName || '');
      setS3KeyPrefix(data.s3KeyPrefix || 'lik28/data/');
      setS3Region(data.s3Region || 'ru-1');

      setMegafonApiVersion(data.megafonApiVersion || 'json_rpc');
      setMegafonApiUrl(data.megafonApiUrl || 'https://data-api.cp.megafon.ru/v2.0');
      setMegafonReportId(data.megafonReportId ? String(data.megafonReportId) : '133186');
      setMegafonLastCommunicationId(data.megafonLastCommunicationId || '');
      setMegafonLastPollingError(data.megafonLastPollingError || '');
      setMegafonLastPollingErrorClass(data.megafonLastPollingErrorClass || '');
      setMegafonLastPollingErrorAt(data.megafonLastPollingErrorAt || '');
      setMegafonToken(data.megafonToken || '');
      setMegafonRestDomain(data.megafonRestDomain || '');
      setMegafonRestToken(data.megafonRestToken || '');
      setMegafonCrmToken(data.megafonCrmToken || '');
      setMegafonRestPollingPeriod(data.megafonRestPollingPeriod || 'today');
      setMegafonLkLogin(data.megafonLkLogin || '');
      setMegafonLkPassword(data.megafonLkPassword || '');
      setMegafonWebhookUrl(data.megafonWebhookUrl || '/api/calls/webhook');
      setMegafonAutoImport(data.megafonAutoImport !== false);
      setMegafonPollingEnabled(!!data.megafonPollingEnabled);
      setMegafonPollingIntervalMinutes(data.megafonPollingIntervalMinutes || 15);

      setVkToken(data.vkToken || '');
      setVkChatId(data.vkChatId || '');
      setVkTemplate(data.vkTemplate || '');
      setVkEnabled(!!data.vkEnabled);
      setVkDailyReportEnabled(data.vkDailyReportEnabled !== false);
      setVkDailyReportTime(data.vkDailyReportTime || '21:05');
      setVkLastDailyReportDate(data.vkLastDailyReportDate || '');
      setVkLastDailyReportSentAt(data.vkLastDailyReportSentAt || '');
      setVkLastDailyReportError(data.vkLastDailyReportError || '');
      if (data.salonTimeZone) setSalonTimeZone(data.salonTimeZone);

      setYclientsLogin(data.yclientsLogin || '');
      setYclientsPassword(data.yclientsPassword || '');
      setYclientsPartnerToken(data.yclientsPartnerToken || '');
      setYclientsSalonId(data.yclientsSalonId || '');
      setYclientsEnabled(!!data.yclientsEnabled);

      if (data.ttlSettings) {
        setTtlAudioDays(data.ttlSettings.audioDays || 14);
        setTtlTranscriptDays(data.ttlSettings.transcriptDays || 30);
        setTtlFullDeleteDays(data.ttlSettings.fullDeleteDays || 90);
      }
    } catch (err: any) {
      setSaveError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const fetchQueue = async () => {
    try {
      const res = await fetch('/api/gigachat/queue', { headers: getHeaders() });
      if (res.ok) {
        const d = await res.json();
        setQueueStatus(d.queue);
      }
    } catch {}
  };

  useEffect(() => {
    loadCredentials();
    fetchQueue();
    const interval = setInterval(fetchQueue, 5000);
    return () => clearInterval(interval);
  }, []);

  const handleSaveAll = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setSaving(true);
    setSaveSuccess(null);
    setSaveError(null);

    try {
      const body = {
        salonName: salonName.trim() || DEFAULT_SALON_NAME,
        gigachatAuthKey,
        gigachatModel,
        gigachatScope,
        customSystemPrompt: customSystemPrompt.trim(),
        storeEncryptionKey,
        yandexApiKey,
        yandexFolderId,
        yandexServiceAccountId,
        yandexServiceAccountKeyFile,
        yandexServiceAccountKeyJson,
        transcriptionModel,
        tbankApiKey,
        tbankSecretKey,
        gigaamApiUrl: sanitizeGigaAmUrlClient(gigaamApiUrl),
        gigaamApiKey: gigaamApiKey.trim(),
        gigaamVariant,
        yandexStorageBucket,
        yandexStorageAccessKey,
        yandexStorageSecretKey,
        yandexStorageEndpoint,
        yandexStorageRegion,
        s3Endpoint,
        s3AccessKey,
        s3SecretKey,
        s3BucketName,
        s3KeyPrefix,
        s3Region,
        megafonApiVersion,
        megafonApiUrl: megafonApiUrl.trim(),
        megafonReportId: megafonReportId.trim() ? Number(megafonReportId.trim()) : undefined,
        megafonToken,
        megafonRestDomain,
        megafonRestToken,
        megafonCrmToken,
        megafonRestPollingPeriod,
        megafonLkLogin,
        megafonLkPassword,
        megafonWebhookUrl,
        megafonAutoImport,
        megafonPollingEnabled,
        megafonPollingIntervalMinutes,
        vkToken,
        vkChatId,
        vkTemplate,
        vkEnabled,
        vkDailyReportEnabled,
        vkDailyReportTime,
        yclientsLogin,
        yclientsPassword,
        yclientsPartnerToken,
        yclientsSalonId,
        yclientsEnabled,
        ttlSettings: {
          audioDays: ttlAudioDays,
          transcriptDays: ttlTranscriptDays,
          fullDeleteDays: ttlFullDeleteDays,
          accessLogDays: 365,
        },
      };

      const res = await fetch('/api/admin/credentials', {
        method: 'POST',
        headers: getHeaders(),
        body: JSON.stringify(body),
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Ошибка сохранения настроек');

      setSaveSuccess(data.message || 'Все настройки, ключи и токены успешно сохранены');
      if (storeEncryptionKey) {
        setStoreEncryptionKeyConfigured(true);
      }
      setTbankConfigured(Boolean(tbankApiKey.trim() && tbankSecretKey.trim()));
      const isCloudRuGiga = gigaamApiUrl.toLowerCase().includes('cloud.ru') || gigaamVariant.includes('/');
      setGigaamConfigured(isCloudRuGiga ? Boolean(gigaamApiKey.trim()) : Boolean(gigaamApiUrl.trim()));
      setYandexConfigured(Boolean(yandexApiKey.trim() || yandexKeyInfo.configured));
      onConfigUpdated?.();
    } catch (err: any) {
      setSaveError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveSalonNameOnly = async () => {
    const clean = salonName.trim();
    if (!clean) {
      setSaveError('Название салона красоты не может быть пустым');
      return;
    }
    setSavingSalonOnly(true);
    setSalonSaveSuccess(null);
    setSaveError(null);
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: getHeaders(),
        body: JSON.stringify({ salonName: clean }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Ошибка сохранения названия салона');
      setSalonSaveSuccess('Название салона красоты успешно обновлено!');
      setTimeout(() => setSalonSaveSuccess(null), 3500);
    } catch (err: any) {
      setSaveError(err.message);
    } finally {
      setSavingSalonOnly(false);
    }
  };

  const handleSavePromptOnly = async () => {
    setSavingPromptOnly(true);
    setPromptSaveSuccess(null);
    setPromptSaveError(null);
    try {
      const res = await fetch('/api/admin/credentials', {
        method: 'POST',
        headers: getHeaders(),
        body: JSON.stringify({ customSystemPrompt: customSystemPrompt.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Ошибка сохранения системного промпта');
      setPromptSaveSuccess('Системный промпт ИИ успешно сохранён и активирован для всех звонков!');
      setTimeout(() => setPromptSaveSuccess(null), 4000);
    } catch (err: any) {
      setPromptSaveError(err.message);
    } finally {
      setSavingPromptOnly(false);
    }
  };

  const handleResetPromptToDefault = async () => {
    if (!confirm('Сбросить системный промпт ИИ к заводскому эталонному значению?')) return;
    setSavingPromptOnly(true);
    setPromptSaveSuccess(null);
    setPromptSaveError(null);
    try {
      const res = await fetch('/api/admin/reset-system-prompt', {
        method: 'POST',
        headers: getHeaders(),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Ошибка сброса промпта');
      setCustomSystemPrompt('');
      if (data.defaultSystemPrompt) {
        setDefaultSystemPrompt(data.defaultSystemPrompt);
      }
      setPromptSaveSuccess('Системный промпт успешно сброшен к заводскому значению по умолчанию!');
      setTimeout(() => setPromptSaveSuccess(null), 4000);
    } catch (err: any) {
      setPromptSaveError(err.message);
    } finally {
      setSavingPromptOnly(false);
    }
  };

  const handleLoadDefaultIntoEditor = () => {
    if (defaultSystemPrompt) {
      setCustomSystemPrompt(defaultSystemPrompt);
      setPromptSaveSuccess('Заводской эталонный промпт скопирован в редактор. Вы можете отредактировать его и сохранить.');
      setTimeout(() => setPromptSaveSuccess(null), 4000);
    }
  };

  const handleAppendInstruction = (snippet: string) => {
    const current = customSystemPrompt.trim() || defaultSystemPrompt.trim();
    setCustomSystemPrompt(`${current}\n\n${snippet}`);
    setPromptSaveSuccess('Правило добавлено в текст промпта. Нажмите «Сохранить промпт» для применения.');
    setTimeout(() => setPromptSaveSuccess(null), 4000);
  };

  const handleGenerateEncryptionKey = () => {
    const array = new Uint8Array(32);
    window.crypto.getRandomValues(array);
    const hexKey = Array.from(array, b => b.toString(16).padStart(2, '0')).join('');
    setStoreEncryptionKey(hexKey);
    setShowStoreEncryptionKey(true);
    setSaveSuccess('Сгенерирован криптостойкий 256-битный ключ (64 hex). Сохраните настройки для активации!');
  };

  const handleCopyEncryptionKey = async () => {
    if (!storeEncryptionKey) return;
    try {
      await navigator.clipboard.writeText(storeEncryptionKey);
      setCopiedKey(true);
      setTimeout(() => setCopiedKey(false), 2000);
    } catch {
      // Fallback
    }
  };

  const handleUploadAuthorizedKey = async (file: File) => {
    setUploadingYandexKey(true);
    setYandexUploadResult(null);
    try {
      const text = await file.text();
      let parsed: any;
      try {
        parsed = JSON.parse(text);
      } catch (err: any) {
        throw new Error('Файл не является валидным JSON: ' + err.message);
      }

      if (!parsed.service_account_id && !parsed.id && !parsed.private_key) {
        throw new Error('Файл authorized_key.json должен содержать поля service_account_id и private_key');
      }

      const res = await fetch('/api/admin/yandex-key-upload', {
        method: 'POST',
        headers: getHeaders(),
        body: JSON.stringify({
          keyContent: text,
          customPath: yandexServiceAccountKeyFile || undefined,
        }),
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Ошибка сохранения файла на сервере');
      }

      setYandexUploadResult({
        ok: true,
        msg: `Ключ успешно загружен! Сервисный аккаунт: ${data.serviceAccountId || 'подтвержден'}`,
      });
      if (data.filePath) {
        setYandexServiceAccountKeyFile(data.filePath);
      }
      if (data.keyInfo) {
        setYandexKeyInfo(data.keyInfo);
      }
      setYandexServiceAccountKeyJson(text);
    } catch (err: any) {
      setYandexUploadResult({ ok: false, msg: err.message });
    } finally {
      setUploadingYandexKey(false);
    }
  };

  const handleTestYandex = async () => {
    setTestingYandex(true);
    setYandexTestResult(null);
    try {
      const res = await fetch('/api/admin/test/yandex', {
        method: 'POST',
        headers: getHeaders(),
        body: JSON.stringify({
          apiKey: yandexApiKey,
          folderId: yandexFolderId,
        }),
      });
      const data = await res.json();
      if (data.success) {
        setYandexTestResult({ ok: true, msg: data.message });
      } else {
        setYandexTestResult({ ok: false, msg: data.error || 'Ошибка проверки авторизации Yandex Cloud' });
      }
    } catch (err: any) {
      setYandexTestResult({ ok: false, msg: err.message });
    } finally {
      setTestingYandex(false);
    }
  };

  const handleSelectDefaultStt = async (newModel: SttProvider) => {
    setTranscriptionModel(newModel);
    setSavingSttOnly(true);
    setSttSaveMessage(null);
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: getHeaders(),
        body: JSON.stringify({ transcriptionModel: newModel }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Не удалось обновить модель транскрибации');
      setSttSaveMessage({ ok: true, msg: 'Активная модель транскрибации речи сохранена.' });
      onConfigUpdated?.();
      setTimeout(() => setSttSaveMessage(null), 3500);
    } catch (err: any) {
      setSttSaveMessage({ ok: false, msg: err.message || 'Ошибка сохранения модели' });
    } finally {
      setSavingSttOnly(false);
    }
  };

  const handleTestTbank = async () => {
    setTestingTbank(true);
    setTbankTestResult(null);
    try {
      const res = await fetch('/api/admin/test/tbank', {
        method: 'POST',
        headers: getHeaders(),
        body: JSON.stringify({
          apiKey: tbankApiKey,
          secretKey: tbankSecretKey,
        }),
      });
      const data = await res.json();
      if (data.success) {
        setTbankTestResult({ ok: true, msg: data.message });
      } else {
        setTbankTestResult({ ok: false, msg: data.error || 'Ошибка проверки T-Bank VoiceKit' });
      }
    } catch (err: any) {
      setTbankTestResult({ ok: false, msg: err.message });
    } finally {
      setTestingTbank(false);
    }
  };

  const handleSaveGigaAmOnly = async (activateAsDefault: boolean = false) => {
    setSavingGigaamOnly(true);
    setGigaamTestResult(null);
    try {
      const cleanGigaUrl = sanitizeGigaAmUrlClient(gigaamApiUrl);
      const payload: Record<string, any> = {
        gigaamApiUrl: cleanGigaUrl,
        gigaamApiKey: gigaamApiKey.trim(),
        gigaamVariant,
      };
      if (cleanGigaUrl !== gigaamApiUrl) {
        setGigaamApiUrl(cleanGigaUrl);
      }
      if (activateAsDefault) {
        payload.transcriptionModel = 'gigaam_v3';
      }
      const res = await fetch('/api/admin/credentials', {
        method: 'POST',
        headers: getHeaders(),
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Ошибка сохранения настроек GigaASR');

      const isCloudRuGiga = gigaamApiUrl.toLowerCase().includes('cloud.ru') || gigaamVariant.includes('/');
      setGigaamConfigured(isCloudRuGiga ? Boolean(gigaamApiKey.trim()) : Boolean(gigaamApiUrl.trim()));
      if (activateAsDefault) {
        setTranscriptionModel('gigaam_v3');
      }
      setGigaamTestResult({
        ok: true,
        msg: activateAsDefault
          ? 'Настройки GigaASR сохранены и выбраны как активная модель транскрибации речи.'
          : 'Настройки GigaASR / GigaAM v3 сохранены в зашифрованное хранилище.',
      });
      onConfigUpdated?.();
    } catch (err: any) {
      setGigaamTestResult({ ok: false, msg: err.message || 'Ошибка сохранения GigaASR' });
    } finally {
      setSavingGigaamOnly(false);
    }
  };

  const handleTestGigaAm = async () => {
    setTestingGigaam(true);
    setGigaamTestResult(null);
    try {
      const cleanGigaUrl = sanitizeGigaAmUrlClient(gigaamApiUrl);
      if (cleanGigaUrl !== gigaamApiUrl) {
        setGigaamApiUrl(cleanGigaUrl);
      }
      const res = await fetch('/api/admin/test/gigaam', {
        method: 'POST',
        headers: getHeaders(),
        body: JSON.stringify({
          apiUrl: cleanGigaUrl,
          apiKey: gigaamApiKey.trim(),
          variant: gigaamVariant,
        }),
      });
      const data = await res.json();
      if (data.success) {
        setGigaamTestResult({ ok: true, msg: data.message });
      } else {
        setGigaamTestResult({ ok: false, msg: data.error || 'Ошибка проверки сервера GigaAM v3' });
      }
    } catch (err: any) {
      setGigaamTestResult({ ok: false, msg: err.message });
    } finally {
      setTestingGigaam(false);
    }
  };

  const handleTestYandexStorage = async () => {
    setTestingYandexStorage(true);
    setYandexStorageTestResult(null);
    try {
      const res = await fetch('/api/admin/test/yandex-storage', {
        method: 'POST',
        headers: getHeaders(),
        body: JSON.stringify({
          endpoint: yandexStorageEndpoint,
          accessKey: yandexStorageAccessKey,
          secretKey: yandexStorageSecretKey,
          bucket: yandexStorageBucket,
          region: yandexStorageRegion,
        }),
      });
      const data = await res.json();
      if (data.success) {
        setYandexStorageTestResult({ ok: true, msg: data.message });
      } else {
        setYandexStorageTestResult({ ok: false, msg: data.error || 'Ошибка проверки Yandex Storage' });
      }
    } catch (err: any) {
      setYandexStorageTestResult({ ok: false, msg: err.message });
    } finally {
      setTestingYandexStorage(false);
    }
  };

  const applyTimewebStoragePreset = () => {
    setS3Endpoint('https://s3.timeweb.cloud');
    setS3Region('ru-1');
  };

  const handleTestGigaChat = async () => {
    setTestingGiga(true);
    setGigaTestResult(null);
    try {
      const res = await fetch('/api/admin/test/gigachat', {
        method: 'POST',
        headers: getHeaders(),
        body: JSON.stringify({ authKey: gigachatAuthKey, scope: gigachatScope }),
      });
      const data = await res.json();
      if (data.success) {
        setGigaTestResult({ ok: true, msg: `${data.message} (${data.expiresAt || ''})` });
      } else {
        setGigaTestResult({ ok: false, msg: data.error || 'Ошибка проверки' });
      }
      fetchQueue();
    } catch (err: any) {
      setGigaTestResult({ ok: false, msg: err.message });
    } finally {
      setTestingGiga(false);
    }
  };

  const handleTestS3 = async () => {
    setTestingS3(true);
    setS3TestResult(null);
    try {
      const res = await fetch('/api/admin/test/s3', {
        method: 'POST',
        headers: getHeaders(),
        body: JSON.stringify({
          endpoint: s3Endpoint,
          accessKey: s3AccessKey,
          secretKey: s3SecretKey,
          bucket: s3BucketName,
          region: s3Region,
        }),
      });
      const data = await res.json();
      if (data.success) {
        setS3TestResult({ ok: true, msg: data.message });
      } else {
        setS3TestResult({ ok: false, msg: data.error || 'Сбой S3' });
      }
    } catch (err: any) {
      setS3TestResult({ ok: false, msg: err.message });
    } finally {
      setTestingS3(false);
    }
  };

  const handleTestVk = async () => {
    setTestingVk(true);
    setVkTestResult(null);
    try {
      const res = await fetch('/api/admin/test/vk', {
        method: 'POST',
        headers: getHeaders(),
        body: JSON.stringify({ token: vkToken, chatId: vkChatId }),
      });
      const data = await res.json();
      if (data.success) {
        setVkTestResult({ ok: true, msg: data.message });
      } else {
        setVkTestResult({ ok: false, msg: data.error || 'Ошибка отправки в VK' });
      }
    } catch (err: any) {
      setVkTestResult({ ok: false, msg: err.message });
    } finally {
      setTestingVk(false);
    }
  };

  const handlePreviewDailyVk = async () => {
    setLoadingDailyVkPreview(true);
    setDailyVkResult(null);
    try {
      const qs = dailyVkDate ? `?date=${encodeURIComponent(dailyVkDate)}` : '';
      const res = await fetch(`/api/vk/daily-report/preview${qs}`, {
        headers: getHeaders(),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setDailyVkPreview(data.message || '');
        if (!dailyVkDate && data.date) setDailyVkDate(data.date);
      } else {
        setDailyVkResult({ ok: false, msg: data.error || 'Не удалось сформировать предпросмотр' });
      }
    } catch (err: any) {
      setDailyVkResult({ ok: false, msg: err.message || 'Ошибка соединения' });
    } finally {
      setLoadingDailyVkPreview(false);
    }
  };

  const handleSendDailyVkNow = async () => {
    setSendingDailyVk(true);
    setDailyVkResult(null);
    try {
      const res = await fetch('/api/vk/daily-report/send', {
        method: 'POST',
        headers: getHeaders(),
        body: JSON.stringify({
          date: dailyVkDate || undefined,
          force: true,
          token: vkToken,
          chatId: vkChatId,
        }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setDailyVkResult({
          ok: true,
          msg: `Итоги дня за ${data.metrics?.formattedDate || data.date} отправлены в VK (звонков: ${data.metrics?.totalCalls ?? 0}, записей: ${data.metrics?.bookingsCount ?? 0}).`,
        });
        if (data.message) setDailyVkPreview(data.message);
        if (data.date) setVkLastDailyReportDate(data.date);
        setVkLastDailyReportSentAt(new Date().toISOString());
        setVkLastDailyReportError('');
      } else {
        setDailyVkResult({ ok: false, msg: data.error || 'Ошибка отправки дневного отчёта в VK' });
      }
    } catch (err: any) {
      setDailyVkResult({ ok: false, msg: err.message || 'Ошибка соединения' });
    } finally {
      setSendingDailyVk(false);
    }
  };

  const handleTestYclients = async () => {
    setTestingYclients(true);
    setYclientsTestResult(null);
    try {
      const res = await fetch('/api/admin/test/yclients', {
        method: 'POST',
        headers: getHeaders(),
        body: JSON.stringify({
          login: yclientsLogin,
          password: yclientsPassword,
          partnerToken: yclientsPartnerToken,
          salonId: yclientsSalonId,
        }),
      });
      const data = await res.json();
      if (data.success) {
        const masterNames = Array.isArray(data.masters)
          ? data.masters.map((m: any) => m?.name).filter(Boolean)
          : [];
        setYclientsTestResult({
          ok: true,
          msg: data.message || `Получено мастеров: ${masterNames.length}`,
          masters: masterNames,
        });
      } else {
        setYclientsTestResult({ ok: false, msg: data.error || 'Ошибка чтения мастеров из YClients' });
      }
    } catch (err: any) {
      setYclientsTestResult({ ok: false, msg: err.message });
    } finally {
      setTestingYclients(false);
    }
  };

  const handleCopyWebhookUrl = (path: string = '/crm_integration.php') => {
    try {
      const fullUrl = `${window.location.origin}${path}`;
      navigator.clipboard.writeText(fullUrl);
      setCopiedWebhook(true);
      setTimeout(() => setCopiedWebhook(false), 2500);
    } catch {
      // fallback
    }
  };

  const handleTestWcgpConnection = async () => {
    setTestingWcgp(true);
    setWcgpTestResult(null);
    try {
      const res = await fetch('/api/megafon/rest/test-connection', {
        method: 'POST',
        headers: {
          ...getHeaders(),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          domain: megafonRestDomain,
          token: megafonRestToken || megafonToken
        })
      });
      const data = await res.json();
      if (data.success) {
        setWcgpTestResult({
          ok: true,
          message: data.message || `Связь установлена! Найдено сотрудников: ${data.count}`,
          accounts: data.accounts
        });
      } else {
        setWcgpTestResult({
          ok: false,
          message: data.error || 'Ошибка подключения к ВАТС',
          tip: data.tip
        });
      }
    } catch (err: any) {
      setWcgpTestResult({ ok: false, message: err.message || 'Ошибка сети' });
    } finally {
      setTestingWcgp(false);
    }
  };

  const handleFetchWcgpHistory = async () => {
    setSyncingWcgpHistory(true);
    setWcgpHistoryResult(null);
    try {
      const res = await fetch('/api/megafon/rest/fetch-history', {
        method: 'POST',
        headers: {
          ...getHeaders(),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          domain: megafonRestDomain,
          token: megafonRestToken || megafonToken,
          period: megafonRestPollingPeriod
        })
      });
      const data = await res.json();
      if (data.success) {
        setWcgpHistoryResult(data.message || `Выгружено звонков: ${data.found}, новых: ${data.importedCount}`);
        setTimeout(() => window.location.reload(), 2000);
      } else {
        setWcgpHistoryResult(`Ошибка: ${data.error || 'Не удалось выгрузить историю'}`);
      }
    } catch (err: any) {
      setWcgpHistoryResult(`Ошибка: ${err.message || err}`);
    } finally {
      setSyncingWcgpHistory(false);
    }
  };

  const handleMakeTestCall = async () => {
    if (!testCallUser || !testCallPhone) return;
    setMakingCall(true);
    setMakeCallResult(null);
    try {
      const res = await fetch('/api/megafon/rest/make-call', {
        method: 'POST',
        headers: {
          ...getHeaders(),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          user: testCallUser,
          phone: testCallPhone,
          domain: megafonRestDomain,
          token: megafonRestToken || megafonToken
        })
      });
      const data = await res.json();
      if (data.success) {
        setMakeCallResult({ ok: true, message: `Вызов инициирован! ID: ${data.callId}` });
      } else {
        setMakeCallResult({ ok: false, message: data.error || 'Ошибка инициации звонка' });
      }
    } catch (err: any) {
      setMakeCallResult({ ok: false, message: err.message || 'Ошибка сети' });
    } finally {
      setMakingCall(false);
    }
  };

  const formatMegafonErrorClassLabel = (errClass?: string): string => {
    switch (errClass) {
      case 'validation_error':
        return 'Ошибка конфигурации / параметров';
      case 'auth_error':
        return 'Ошибка авторизации (токен)';
      case 'params_error':
        return 'Некорректные параметры запроса';
      case 'method_or_endpoint_error':
        return 'Неверный метод или URL API';
      case 'rate_limit':
        return 'Превышен лимит запросов (429)';
      case 'network_timeout':
        return 'Сетевая ошибка / таймаут';
      case 'server_error':
        return 'Внутренняя ошибка сервера АТС';
      default:
        return errClass ? `Ошибка (${errClass})` : 'Ошибка опроса АТС';
    }
  };

  const handleManualPeriodSync = async () => {
    setSyncingPeriod(true);
    setSyncPeriodResult(null);
    try {
      const start = new Date(fromDate).toISOString();
      const end = new Date(toDate).toISOString();
      const res = await fetch('/api/calls/poll-now', {
        method: 'POST',
        headers: getHeaders(),
        body: JSON.stringify({ start, end }),
      });
      const text = await res.text();
      let data: any = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        throw new Error(res.ok ? 'Некорректный формат ответа сервера' : `Ошибка сервера (${res.status}): ${text.slice(0, 120)}`);
      }

      if (res.ok && data.success) {
        setSyncPeriodResult({
          ok: true,
          text: `Успешно! Добавлено звонков: ${data.importedCount ?? data.imported ?? 0} из ${data.found ?? 0} найденных.`,
        });
        if (data.lastCommunicationId) {
          setMegafonLastCommunicationId(String(data.lastCommunicationId));
        }
        setMegafonLastPollingError('');
        setMegafonLastPollingErrorClass('');
        setMegafonLastPollingErrorAt('');
      } else {
        const errText = data.error || 'Не удалось выполнить опрос АТС';
        const errClass = data.errorClass || 'server_error';
        setSyncPeriodResult({
          ok: false,
          text: errText,
          errorClass: errClass,
        });
        setMegafonLastPollingError(errText);
        setMegafonLastPollingErrorClass(errClass);
        setMegafonLastPollingErrorAt(new Date().toISOString());
      }
    } catch (err: any) {
      setSyncPeriodResult({
        ok: false,
        text: err.message || 'Сетевая ошибка при опросе АТС',
        errorClass: 'network_timeout',
      });
    } finally {
      setSyncingPeriod(false);
    }
  };

  const handleRunCleanupNow = async () => {
    if (!confirm('Запустить немедленное удаление просроченных аудиозаписей и деперсонализацию по 152-ФЗ?')) return;
    setRunningCleanup(true);
    setCleanupResult(null);
    try {
      const res = await fetch('/api/settings/cleanup-now', {
        method: 'POST',
        headers: getHeaders(),
      });
      const data = await res.json();
      setCleanupResult(data.result || data);
    } catch (err: any) {
      alert(`Ошибка очистки: ${err.message}`);
    } finally {
      setRunningCleanup(false);
    }
  };

  return (
    <form onSubmit={handleSaveAll} className="space-y-6" id="credentials-settings-form">
      {/* Top Controls */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 bg-slate-50 p-4 rounded-xl border border-slate-200">
        <div>
          <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
            <Key className="w-4 h-4 text-emerald-600" />
            Управление токенами, API-ключами и внешними сервисами
          </h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Все секретные ключи шифруются по алгоритму AES-256-GCM в файле <code>data-store.enc</code>
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowKeys(!showKeys)}
            className="px-3 py-2 bg-white hover:bg-slate-100 border border-slate-200 rounded-lg text-xs font-bold text-slate-700 transition-colors flex items-center gap-1.5"
          >
            {showKeys ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            {showKeys ? 'Скрыть токены' : 'Показать токены'}
          </button>
          <button
            type="submit"
            disabled={saving}
            className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-400 text-white rounded-lg text-xs font-bold transition-all shadow-xs flex items-center gap-1.5"
            id="save-all-credentials-btn"
          >
            <Save className="w-4 h-4" /> {saving ? 'Сохранение...' : 'Сохранить все настройки'}
          </button>
        </div>
      </div>

      {/* Status Alerts */}
      {saveError && (
        <div className="bg-rose-50 border border-rose-200 rounded-xl p-3 flex items-start gap-2.5 text-xs text-rose-800">
          <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
          <span>{saveError}</span>
        </div>
      )}
      {saveSuccess && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3 flex items-start gap-2.5 text-xs text-emerald-800">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
          <span>{saveSuccess}</span>
        </div>
      )}

      {/* 0. Salon Name Configuration Card (Название салона красоты) */}
      <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-2xs space-y-4" id="salon-name-admin-card">
        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 pb-3 border-b border-slate-100">
          <div className="flex items-center gap-2.5">
            <div className="p-2 bg-emerald-50 text-emerald-700 rounded-xl">
              <Building2 className="w-5 h-5" />
            </div>
            <div>
              <h4 className="font-bold text-slate-900 text-xs">Наименование салона красоты / Организации</h4>
              <p className="text-[11px] text-slate-500">Используется в протоколах аудита PDF, системных промптах GigaChat и автоинформаторе 152-ФЗ</p>
            </div>
          </div>
          <span className="text-[10px] bg-slate-100 text-slate-700 font-mono font-medium px-2.5 py-0.5 rounded-full border border-slate-200">
            Бренд системы
          </span>
        </div>

        <div className="space-y-3">
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Название салона (ручной ввод)
            </label>
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
              <div className="relative flex-1">
                <input
                  type="text"
                  value={salonName}
                  onChange={(e) => setSalonName(e.target.value)}
                  placeholder="Введите название салона красоты (из SALON_NAME)..."
                  className="w-full px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600 transition-all placeholder:text-slate-400"
                  maxLength={100}
                  id="admin-salon-name-input"
                />
              </div>
              <button
                type="button"
                onClick={handleSaveSalonNameOnly}
                disabled={savingSalonOnly || !salonName.trim()}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 text-white rounded-xl text-xs font-bold transition-all shadow-xs flex items-center justify-center gap-1.5 shrink-0"
                id="admin-save-salon-name-btn"
              >
                <Save className="w-3.5 h-3.5" />
                {savingSalonOnly ? 'Сохранение...' : 'Сохранить название'}
              </button>
            </div>
            {salonSaveSuccess && (
              <div className="mt-2 text-[11px] text-emerald-700 font-semibold flex items-center gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                <span>{salonSaveSuccess}</span>
              </div>
            )}
          </div>

          <div className="flex items-center flex-wrap gap-1.5 pt-1">
            <span className="text-[11px] text-slate-500 font-medium">Быстрые варианты:</span>
            {['LIQ28', 'Лик 28', 'Fashion Look Studio', 'FLS', 'Beauty Studio', 'Mon Amie', 'Магия Красоты'].map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setSalonName(preset)}
                className={`px-2 py-0.5 text-[11px] rounded-lg border transition-all ${
                  salonName === preset
                    ? 'bg-emerald-50 border-emerald-300 text-emerald-800 font-bold'
                    : 'bg-slate-50 hover:bg-slate-100 border-slate-200 text-slate-600'
                }`}
              >
                {preset}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Grid of Integrations */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        
        {/* 1. GigaChat (Сбер) */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-2xs space-y-4">
          <div className="flex items-center justify-between pb-3 border-b border-slate-100">
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-emerald-50 text-emerald-700 rounded-xl">
                <Cpu className="w-5 h-5" />
              </div>
              <div>
                <h4 className="font-bold text-slate-900 text-xs">Сбер GigaChat (ИИ-Анализ звонков)</h4>
                <p className="text-[11px] text-slate-500">Авторизация через Минцифры TLS • FIFO Очередь</p>
              </div>
            </div>
            <span className="text-[10px] bg-emerald-100 text-emerald-800 font-bold px-2 py-0.5 rounded-full">
              Реестр РФ
            </span>
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Ключ авторизации GigaChat (GIGACHAT_AUTH_KEY)*
            </label>
            <input
              type={showKeys ? 'text' : 'password'}
              value={gigachatAuthKey}
              onChange={(e) => setGigachatAuthKey(e.target.value)}
              placeholder="Basic M2QxOW... (Base64 Client ID + Secret)"
              className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono focus:ring-2 focus:ring-emerald-500 focus:bg-white focus:outline-hidden"
              id="admin-gigachat-key-input"
            />
          </div>

          {/* Scope selection */}
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Тип учётной записи (Scope)
            </label>
            <div className="grid grid-cols-3 gap-2">
              {[
                { id: 'GIGACHAT_API_PERS', label: 'Физлица (PERS)' },
                { id: 'GIGACHAT_API_B2B', label: 'Юрлица / ИП (B2B)' },
                { id: 'GIGACHAT_API_CORP', label: 'Корпоративный (CORP)' },
              ].map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setGigachatScope(s.id as any)}
                  className={`py-1.5 px-2 text-[11px] font-bold rounded-xl border text-center transition-all ${
                    gigachatScope === s.id
                      ? 'bg-emerald-600 text-white border-emerald-600 shadow-2xs'
                      : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  {s.label}
                </button>
              ))}
            </div>
            <p className="text-[10px] text-slate-500 mt-1">
              Для ключей из личного кабинета физического лица выберите PERS, для договоров юрлица/ИП — B2B.
            </p>
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">Модель по умолчанию</label>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {(['GigaChat:Lite', 'GigaChat:Pro', 'GigaChat:Max', 'GigaChat:Ultra'] as GigaChatModel[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setGigachatModel(m)}
                  className={`py-2 px-2 text-xs font-bold rounded-xl border text-center transition-all ${
                    gigachatModel === m
                      ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
                      : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  {m.replace('GigaChat:', '')}
                </button>
              ))}
            </div>
          </div>

          {/* Queue & Retry Monitor */}
          <div className="bg-slate-50 p-3 rounded-xl border border-slate-200 text-xs space-y-1.5">
            <div className="flex justify-between items-center text-[11px] font-bold text-slate-700">
              <span>FIFO Очередь запросов (лимит 1 одновр.):</span>
              <span className={queueStatus?.isProcessing ? 'text-amber-600' : 'text-emerald-600'}>
                {queueStatus?.isProcessing ? '⚡ Выполняется запрос' : '💤 Свободна'}
              </span>
            </div>
            <div className="flex justify-between text-[11px] text-slate-500">
              <span>В очереди ожидания:</span>
              <span className="font-mono font-bold">{queueStatus?.pending ?? 0}</span>
            </div>
            <div className="flex justify-between text-[11px] text-slate-500">
              <span>Обработано с перезапуска:</span>
              <span className="font-mono font-bold">{queueStatus?.totalProcessed ?? 0}</span>
            </div>
          </div>

          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              onClick={handleTestGigaChat}
              disabled={testingGiga}
              className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5"
            >
              <Zap className="w-3.5 h-3.5 text-amber-500" />
              {testingGiga ? 'Проверка...' : 'Проверить соединение'}
            </button>
            {gigaTestResult && (
              <span className={`text-[11px] font-medium ${gigaTestResult.ok ? 'text-emerald-700' : 'text-rose-700'}`}>
                {gigaTestResult.msg}
              </span>
            )}
          </div>
        </div>

        {/* 1.1. Настройка системного промпта ИИ (Сбер GigaChat) */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-2xs space-y-4 lg:col-span-2" id="ai-system-prompt-card">
          <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 pb-3 border-b border-slate-100">
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-emerald-50 text-emerald-700 rounded-xl">
                <Sparkles className="w-5 h-5 text-emerald-600" />
              </div>
              <div>
                <h4 className="font-bold text-slate-900 text-xs">Системный промпт ИИ (GigaChat)</h4>
                <p className="text-[11px] text-slate-500">
                  Инструкции для модели по извлечению параметров звонка (ФИО мастера/клиента, услуги, даты, время)
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <span className={`text-[10px] font-bold px-2.5 py-0.5 rounded-full border ${
                customSystemPrompt.trim().length > 0
                  ? 'bg-amber-50 text-amber-800 border-amber-300'
                  : 'bg-emerald-50 text-emerald-800 border-emerald-200'
              }`}>
                {customSystemPrompt.trim().length > 0 ? '⚠️ Кастомный промпт перекрывает встроенный' : '✓ Встроенный эталон активен'}
              </span>
            </div>
          </div>

          {customSystemPrompt.trim().length > 0 && (
            <div className="p-3.5 bg-amber-50 border border-amber-300 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-900">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <div>
                  <div className="font-bold">Внимание: используется кастомный промпт вместо встроенного</div>
                  <p className="text-[11px] text-amber-800 mt-0.5 leading-relaxed">
                    Сохранённый пользовательский текст полностью перекрывает встроенный системный шаблон (поэтому правки встроенного эталона, правил этапов 1–4 и few-shot примеров не применяются, хотя метаданные времени звонка добавляются автоматически). Чтобы вернуться к актуальному встроенному промпту, очистите поле или нажмите кнопку справа.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={handleResetPromptToDefault}
                disabled={savingPromptOnly}
                className="shrink-0 px-3 py-1.5 bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white font-semibold rounded-lg text-[11px] transition-colors shadow-xs"
              >
                Сбросить к встроенному
              </button>
            </div>
          )}

          {/* Информационный баннер по правилам извлечения (ФИО с заглавной буквы, 152-ФЗ, запрет паразитных слов) */}
          <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl space-y-2 text-xs">
            <div className="font-bold text-slate-800 flex items-center gap-1.5 text-xs">
              <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              Регламент модели по извлечению данных из устной речи (152-ФЗ и орфография РФ):
            </div>
            <ul className="text-[11px] text-slate-600 space-y-1 list-disc pl-4 leading-relaxed">
              <li>
                <strong className="text-slate-800">Фамилии и имена (ФИО) строго с заглавной буквы:</strong> В русском языке любые имена и фамилии специалистов («Елена Валиулова», «Татьяна Валиулова», «Арина Егорова», «Кристина») ВСЕГДА пишутся с прописной (заглавной) буквы, даже если в стенограмме распознано со строчной.
              </li>
              <li>
                <strong className="text-slate-800">Категорический запрет мусорных слов:</strong> Модели строго запрещено подставлять в поле мастера предлоги, местоимения, частицы и глаголы («Меня Вот», «Записались», «Будете», «Оставьте», «Студио», «Вас Плохо»). Мастер — это только реальное имя или фамилия человека.
              </li>
              <li>
                <strong className="text-slate-800">Услуги, даты и время записи:</strong> Четкая фиксация названия процедуры («маникюр с покрытием», «педикюр», «макияж»), даты («8 ноября», «5 января», «завтра») и времени в формате «ЧЧ:ММ» («15:00», «19:00»), включая распознавание устного счета («15 0 0» → «15:00»).
              </li>
            </ul>
          </div>

          {/* Быстрые вставки правил */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="block text-xs font-bold text-slate-700">
                Быстрая вставка директив в промпт:
              </label>
              <span className="text-[10px] text-slate-400">
                Нажмите кнопку, чтобы добавить правило в конец промпта
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => handleAppendInstruction('ВНИМАНИЕ: Все фамилии и имена мастеров и клиентов ВСЕГДА пиши С ЗАГЛАВНОЙ БУКВЫ («Елена Валиулова», «Татьяна Валиулова»). Любые имена из устной речи приводи к заглавной букве!')}
                className="px-2.5 py-1 text-[11px] bg-slate-100 hover:bg-slate-200 text-slate-800 font-medium rounded-lg border border-slate-200 transition-colors"
              >
                + Правило ФИО с заглавной буквы
              </button>
              <button
                type="button"
                onClick={() => handleAppendInstruction('СТРОГИЙ ЗАПРЕТ: Никогда не пиши в поле мастера слова-паразиты («Меня Вот», «Записались», «Будете», «Студио»)! Мастер — это строго имя реального сотрудника салона.')}
                className="px-2.5 py-1 text-[11px] bg-slate-100 hover:bg-slate-200 text-slate-800 font-medium rounded-lg border border-slate-200 transition-colors"
              >
                + Запрет мусорных слов («Меня Вот»)
              </button>
              <button
                type="button"
                onClick={() => handleAppendInstruction('ФОРМАТ ВРЕМЕНИ: Фиксируй время строго в формате ЧЧ:ММ («15:00», «19:00»). Устный счет вроде «15 0 0» или «13 0 0» распознавай как «15:00» и «13:00».')}
                className="px-2.5 py-1 text-[11px] bg-slate-100 hover:bg-slate-200 text-slate-800 font-medium rounded-lg border border-slate-200 transition-colors"
              >
                + Формат времени ЧЧ:ММ
              </button>
              <button
                type="button"
                onClick={() => handleAppendInstruction(`НАЗВАНИЕ САЛОНА: Официальное название салона — «${salonName || DEFAULT_SALON_NAME}». Регламент приветствия обязателен.`)}
                className="px-2.5 py-1 text-[11px] bg-slate-100 hover:bg-slate-200 text-slate-800 font-medium rounded-lg border border-slate-200 transition-colors"
              >
                + Бренд салона
              </button>
            </div>
          </div>

          {/* Редактор промпта */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="block text-xs font-bold text-slate-700">
                Текст системного промпта для GigaChat:
              </label>
              <div className="flex items-center gap-3 text-[11px] text-slate-400 font-mono">
                <span>Символов: {customSystemPrompt.length || defaultSystemPrompt.length}</span>
                <span>Слов: {(customSystemPrompt || defaultSystemPrompt).split(/\s+/).filter(Boolean).length}</span>
              </div>
            </div>

            <div className="relative">
              <textarea
                rows={11}
                value={customSystemPrompt}
                onChange={(e) => setCustomSystemPrompt(e.target.value)}
                placeholder={defaultSystemPrompt || 'Используется системный промпт по умолчанию...'}
                className="w-full px-3.5 py-2.5 bg-slate-900 text-slate-100 border border-slate-700 rounded-xl text-xs font-mono leading-relaxed focus:ring-2 focus:ring-emerald-500 focus:outline-none shadow-inner"
                id="admin-ai-system-prompt-textarea"
              />
              {!customSystemPrompt && (
                <div className="absolute right-3 bottom-3 pointer-events-none text-[11px] text-slate-400 bg-slate-800/80 px-2 py-1 rounded border border-slate-700">
                  Заводской промпт активен (поле пустое)
                </div>
              )}
            </div>

            <p className="text-[11px] text-slate-500">
              Если поле пустое, GigaChat использует встроенный эталонный промпт с автоматической подстановкой наименования салона «{salonName || DEFAULT_SALON_NAME}» и динамически обновляемым списком мастеров из YClients (ежедневно в 08:00). Заполните это поле, если хотите переопределить системные правила анализа (список мастеров из YClients сохранит приоритет).
            </p>
          </div>

          {/* Статусные сообщения */}
          {promptSaveSuccess && (
            <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3 flex items-start gap-2.5 text-xs text-emerald-800">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              <span>{promptSaveSuccess}</span>
            </div>
          )}
          {promptSaveError && (
            <div className="bg-rose-50 border border-rose-200 rounded-xl p-3 flex items-start gap-2.5 text-xs text-rose-800">
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span>{promptSaveError}</span>
            </div>
          )}

          {/* Кнопки управления промптом */}
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2.5 pt-2 border-t border-slate-100">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleLoadDefaultIntoEditor}
                disabled={savingPromptOnly || !defaultSystemPrompt}
                className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5"
                title="Загрузить текст заводского промпта в редактор для внесения правок"
                id="load-default-prompt-btn"
              >
                <FileText className="w-3.5 h-3.5 text-slate-500" />
                Загрузить заводской эталон в редактор
              </button>
              <button
                type="button"
                onClick={handleResetPromptToDefault}
                disabled={savingPromptOnly}
                className="px-3 py-1.5 bg-slate-100 hover:bg-rose-50 text-slate-600 hover:text-rose-700 rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5"
                title="Сбросить промпт на заводской эталон"
                id="reset-prompt-btn"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Сбросить к заводскому
              </button>
            </div>

            <button
              type="button"
              onClick={handleSavePromptOnly}
              disabled={savingPromptOnly}
              className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-400 text-white rounded-xl text-xs font-bold transition-all shadow-xs flex items-center justify-center gap-1.5"
              id="save-ai-system-prompt-btn"
            >
              <Save className="w-3.5 h-3.5" />
              {savingPromptOnly ? 'Сохранение...' : 'Сохранить системный промпт'}
            </button>
          </div>
        </div>

        {/* 1.5. Выбор активной модели транскрибации речи (STT) */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-2xs space-y-4 lg:col-span-2" id="stt-provider-selector-card">
          <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 pb-3 border-b border-slate-100">
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-indigo-50 text-indigo-700 rounded-xl">
                <Mic className="w-5 h-5" />
              </div>
              <div>
                <h4 className="font-bold text-slate-900 text-xs">Модель транскрибации речи (ASR / STT)</h4>
                <p className="text-[11px] text-slate-500">
                  Выбор движка распознавания для новых звонков и повторной расшифровки · 152-ФЗ
                </p>
              </div>
            </div>
            {sttSaveMessage && (
              <span className={`text-[11px] font-semibold flex items-center gap-1 ${sttSaveMessage.ok ? 'text-emerald-700' : 'text-rose-700'}`}>
                {sttSaveMessage.ok ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertCircle className="w-3.5 h-3.5" />}
                <span>{sttSaveMessage.msg}</span>
              </span>
            )}
          </div>

          <TranscriptionModelSelector
            currentModel={transcriptionModel}
            onSelectModel={handleSelectDefaultStt}
            disabled={savingSttOnly}
            statusMap={{
              yandex_speechkit: yandexConfigured || Boolean(yandexApiKey.trim() || yandexKeyInfo.configured),
              tbank_voicekit: tbankConfigured || Boolean(tbankApiKey.trim() && tbankSecretKey.trim()),
              gigaam_v3:
                gigaamConfigured ||
                (gigaamApiUrl.toLowerCase().includes('cloud.ru') || gigaamVariant.includes('/')
                  ? Boolean(gigaamApiKey.trim())
                  : Boolean(gigaamApiUrl.trim())),
            }}
          />
        </div>

        {/* 1.6. T-Bank VoiceKit (Тинькофф Облако STT) */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-2xs space-y-4" id="tbank-voicekit-card">
          <div className="flex items-center justify-between pb-3 border-b border-slate-100">
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-amber-50 text-amber-700 rounded-xl">
                <Radio className="w-5 h-5" />
              </div>
              <div>
                <h4 className="font-bold text-slate-900 text-xs">T-Bank VoiceKit (Т-Банк Облако STT)</h4>
                <p className="text-[11px] text-slate-500">HS256 JWT авторизация · api.tbank.ru/v1/stt:recognize</p>
              </div>
            </div>
            <span className="text-[11px] font-medium text-slate-500">152-ФЗ · РФ</span>
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              API Key (TBANK_VOICEKIT_API_KEY)*
            </label>
            <input
              type={showKeys ? 'text' : 'password'}
              value={tbankApiKey}
              onChange={(e) => setTbankApiKey(e.target.value)}
              placeholder="Вставьте публичный API Key из личного кабинета T-Bank VoiceKit..."
              className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono focus:ring-2 focus:ring-indigo-500 focus:bg-white focus:outline-hidden"
              id="tbank-api-key-input"
            />
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Secret Key Base64 (TBANK_VOICEKIT_SECRET_KEY)*
            </label>
            <input
              type={showKeys ? 'text' : 'password'}
              value={tbankSecretKey}
              onChange={(e) => setTbankSecretKey(e.target.value)}
              placeholder="Секретный ключ для подписи JWT-токенов (HS256)..."
              className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono focus:ring-2 focus:ring-indigo-500 focus:bg-white focus:outline-hidden"
              id="tbank-secret-key-input"
            />
            <p className="text-[10px] text-slate-500 mt-1">
              Аудио автоматически конвертируется в PCM 16 кГц (LINEAR16) и при необходимости нарезается на сегменты по паузам.
            </p>
          </div>

          <div className="flex items-center gap-2 pt-1 flex-wrap">
            <button
              type="button"
              onClick={handleTestTbank}
              disabled={testingTbank}
              className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5"
              id="test-tbank-voicekit-btn"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${testingTbank ? 'animate-spin text-indigo-600' : ''}`} />
              {testingTbank ? 'Проверка...' : 'Проверить T-Bank VoiceKit'}
            </button>
            {tbankTestResult && (
              <span className={`text-[11px] font-medium ${tbankTestResult.ok ? 'text-emerald-700' : 'text-rose-700'}`}>
                {tbankTestResult.msg}
              </span>
            )}
          </div>
        </div>

        {/* 1.7. GigaASR (Cloud.ru Evolution) / GigaAM v3 (SaluteDevices / Сбер ASR) */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-2xs space-y-4" id="gigaam-v3-card">
          <div className="flex items-center justify-between pb-3 border-b border-slate-100">
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-indigo-50 text-indigo-700 rounded-xl">
                <Cpu className="w-5 h-5" />
              </div>
              <div>
                <h4 className="font-bold text-slate-900 text-xs">GigaASR (Cloud.ru Evolution) / GigaAM v3</h4>
                <p className="text-[11px] text-slate-500">Cloud.ru Foundation Models API или локальный сервер инференса</p>
              </div>
            </div>
            <span className="text-[11px] font-medium text-slate-500">152-ФЗ · РФ</span>
          </div>

          <div className="flex items-center flex-wrap gap-2">
            <span className="text-[11px] font-bold text-slate-600">Быстрый пресет:</span>
            <button
              type="button"
              onClick={() => {
                setGigaamApiUrl('https://foundation-models.api.cloud.ru/v1/audio/transcriptions');
                setGigaamVariant('GigaChat/GigaASR');
              }}
              id="preset-cloudru-gigaasr-btn"
              className={`px-2.5 py-1 text-[11px] font-bold rounded-lg border transition-colors ${
                gigaamApiUrl.toLowerCase().includes('cloud.ru') || gigaamVariant.includes('/')
                  ? 'bg-indigo-600 text-white border-indigo-600'
                  : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
              }`}
            >
              ★ Cloud.ru Evolution (GigaChat/GigaASR)
            </button>
            <button
              type="button"
              onClick={() => {
                if (gigaamApiUrl.toLowerCase().includes('cloud.ru')) {
                  setGigaamApiUrl('');
                }
                if (gigaamVariant.includes('/')) {
                  setGigaamVariant('e2e_rnnt');
                }
              }}
              id="preset-selfhosted-gigaam-btn"
              className={`px-2.5 py-1 text-[11px] font-bold rounded-lg border transition-colors ${
                !gigaamApiUrl.toLowerCase().includes('cloud.ru') && !gigaamVariant.includes('/')
                  ? 'bg-slate-800 text-white border-slate-800'
                  : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
              }`}
            >
              Свой сервер GigaAM v3
            </button>
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              URL эндпоинта API (GIGAAM_API_URL)*
            </label>
            <input
              type="text"
              value={gigaamApiUrl}
              onChange={(e) => setGigaamApiUrl(e.target.value)}
              placeholder="https://foundation-models.api.cloud.ru/v1/audio/transcriptions"
              className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono focus:ring-2 focus:ring-indigo-500 focus:bg-white focus:outline-hidden"
              id="gigaam-api-url-input"
            />
            <p className="text-[10px] text-slate-500 mt-1">
              Для Cloud.ru Evolution нажмите пресет выше или укажите{' '}
              <code>https://foundation-models.api.cloud.ru/v1/audio/transcriptions</code>{' '}
              (обратите внимание на букву <strong>s</strong> в конце <code>transcriptions</code>).
            </p>
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Модель / вариант весов
            </label>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {(
                [
                  { id: 'GigaChat/GigaASR', label: 'GigaChat/GigaASR' },
                  { id: 'GigaChat/SaluteSpeech', label: 'GigaChat/SaluteSpeech' },
                  { id: 'openai/whisper-large-v3', label: 'openai/whisper-large-v3' },
                  { id: 'e2e_rnnt', label: 'e2e_rnnt' },
                  { id: 'e2e_ctc', label: 'e2e_ctc' },
                  { id: 'rnnt', label: 'rnnt' },
                  { id: 'ctc', label: 'ctc' },
                ] as { id: GigaamModelVariant; label: string }[]
              ).map((v) => (
                <button
                  key={v.id}
                  type="button"
                  onClick={() => setGigaamVariant(v.id)}
                  id={`gigaam-variant-btn-${v.id.replace('/', '_')}`}
                  className={`py-1.5 px-2 text-[11px] font-mono font-bold rounded-xl border text-center transition-colors ${
                    gigaamVariant === v.id
                      ? 'bg-indigo-600 text-white border-indigo-600 shadow-2xs'
                      : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  {v.label}
                </button>
              ))}
            </div>
            <p className="text-[10px] text-slate-500 mt-1">
              <code>GigaChat/GigaASR</code>, <code>GigaChat/SaluteSpeech</code>, <code>openai/whisper-large-v3</code> — облачный API Cloud.ru Evolution; <code>e2e_*</code> / <code>rnnt</code> / <code>ctc</code> — self-hosted GigaAM v3.
            </p>
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              API-ключ Cloud.ru Evolution / Bearer Token (GIGAAM_API_KEY)
            </label>
            <input
              type={showKeys ? 'text' : 'password'}
              value={gigaamApiKey}
              onChange={(e) => setGigaamApiKey(e.target.value)}
              placeholder="Обязательно для Cloud.ru Evolution (ключ сервисного аккаунта AI Factory)..."
              className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono focus:ring-2 focus:ring-indigo-500 focus:bg-white focus:outline-hidden"
              id="gigaam-api-key-input"
            />
          </div>

          <div className="flex items-center gap-2 pt-1 flex-wrap">
            <button
              type="button"
              onClick={handleTestGigaAm}
              disabled={testingGigaam || savingGigaamOnly}
              className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5"
              id="test-gigaam-btn"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${testingGigaam ? 'animate-spin text-indigo-600' : ''}`} />
              {testingGigaam ? 'Проверка...' : 'Проверить GigaASR / GigaAM v3'}
            </button>
            <button
              type="button"
              onClick={() => handleSaveGigaAmOnly(false)}
              disabled={savingGigaamOnly || testingGigaam}
              className="px-3 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5"
              id="save-gigaam-only-btn"
            >
              <Save className="w-3.5 h-3.5" />
              {savingGigaamOnly ? 'Сохранение...' : 'Сохранить'}
            </button>
            <button
              type="button"
              onClick={() => handleSaveGigaAmOnly(true)}
              disabled={savingGigaamOnly || testingGigaam}
              className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5"
              id="save-and-activate-gigaam-btn"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              Сохранить и активировать
            </button>
            {gigaamTestResult && (
              <span className={`text-[11px] font-medium ${gigaamTestResult.ok ? 'text-emerald-700' : 'text-rose-700'}`}>
                {gigaamTestResult.msg}
              </span>
            )}
          </div>
        </div>

        {/* 2. Yandex SpeechKit & Сервисный аккаунт */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-2xs space-y-4" id="yandex-cloud-card">
          <div className="flex items-center justify-between pb-3 border-b border-slate-100">
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-red-50 text-red-700 rounded-xl">
                <Globe className="w-5 h-5" />
              </div>
              <div>
                <h4 className="font-bold text-slate-900 text-xs">Yandex SpeechKit (Распознавание речи)</h4>
                <p className="text-[11px] text-slate-500">API-ключ или сервисный аккаунт IAM • 2-канальная транскрибация</p>
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              {geminiConfigured && (
                <span className="text-[10px] bg-blue-50 text-blue-700 font-bold px-2 py-0.5 rounded-full border border-blue-200">
                  Резерв Gemini активен
                </span>
              )}
              <span className="text-[10px] bg-red-100 text-red-800 font-bold px-2 py-0.5 rounded-full">
                Российское облако
              </span>
            </div>
          </div>

          {/* 1. Постоянный API-ключ Yandex Cloud (Основной / Рекомендуемый способ) */}
          <div className="p-3 bg-red-50/50 rounded-xl border border-red-100 space-y-2">
            <div className="flex items-center justify-between">
              <label className="block text-xs font-bold text-slate-800">
                Постоянный API-ключ Yandex Cloud (YC_API_KEY)
              </label>
              <span className="text-[10px] text-red-700 font-semibold bg-red-100/80 px-2 py-0.5 rounded">
                Рекомендуемый способ
              </span>
            </div>
            <input
              type={showKeys ? 'text' : 'password'}
              value={yandexApiKey}
              onChange={(e) => setYandexApiKey(e.target.value)}
              placeholder="AQVN..."
              className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs font-mono focus:ring-2 focus:ring-red-500 focus:bg-white focus:outline-hidden"
              id="yandex-api-key-input"
            />
            <p className="text-[10px] text-slate-500">
              Постоянный ключ для доступа к Yandex SpeechKit. Создаётся в консоли Yandex Cloud (Сервисные аккаунты → Создать API-ключ).
              <span className="block mt-0.5 text-amber-700 font-medium">Важно: копируйте именно <b>Секретный ключ</b> (начинается на AQVN...), а не Идентификатор ключа (aje...).</span>
            </p>
          </div>

          {/* Folder ID & Service Account ID */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Идентификатор каталога (Folder ID)
              </label>
              <input
                type="text"
                value={yandexFolderId}
                onChange={(e) => setYandexFolderId(e.target.value)}
                placeholder="b1g..."
                className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono focus:ring-2 focus:ring-red-500 focus:bg-white focus:outline-hidden"
                id="yandex-folder-id-input"
              />
              <p className="text-[10px] text-slate-400 mt-1">
                Каталог в Yandex Cloud (например: b1gv4k2...)
              </p>
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Идентификатор сервисного аккаунта (SA ID)
              </label>
              <input
                type="text"
                value={yandexServiceAccountId}
                onChange={(e) => setYandexServiceAccountId(e.target.value)}
                placeholder="aje..."
                className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono focus:ring-2 focus:ring-red-500 focus:bg-white focus:outline-hidden"
                id="yandex-sa-id-input"
              />
              <p className="text-[10px] text-slate-400 mt-1">
                ID сервисного аккаунта (для IAM-токенов)
              </p>
            </div>
          </div>

          {/* Загрузка authorized_key.json через админ-панель */}
          <div className="bg-slate-50 p-3.5 rounded-xl border border-dashed border-slate-300 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                <Upload className="w-3.5 h-3.5 text-red-600" />
                Авторизованный ключ authorized_key.json
              </span>
              <label className="cursor-pointer px-3 py-1.5 bg-red-600 hover:bg-red-700 text-white rounded-lg text-xs font-bold transition-all shadow-xs flex items-center gap-1.5">
                <FileCode className="w-3.5 h-3.5" />
                {uploadingYandexKey ? 'Загрузка...' : 'Выбрать файл ключа'}
                <input
                  type="file"
                  accept=".json,application/json"
                  className="hidden"
                  disabled={uploadingYandexKey}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) handleUploadAuthorizedKey(file);
                    e.target.value = '';
                  }}
                  id="yandex-key-file-upload-input"
                />
              </label>
            </div>

            <p className="text-[11px] text-slate-500 leading-relaxed">
              Альтернатива: загрузите JSON-файл ключа сервисного аккаунта для автоматической генерации IAM-токенов.
            </p>

            {/* Статус авторизованного ключа */}
            {yandexKeyInfo?.configured ? (
              <div className="p-2.5 bg-emerald-50 border border-emerald-200 rounded-lg text-[11px] text-emerald-900 space-y-1">
                <div className="flex items-center gap-1.5 font-bold text-emerald-800">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                  Авторизованный ключ подключен и проверен
                </div>
                {yandexKeyInfo.serviceAccountId && (
                  <div className="font-mono text-[10px] text-emerald-700">
                    Service Account ID: <span className="font-bold">{yandexKeyInfo.serviceAccountId}</span>
                  </div>
                )}
                {yandexKeyInfo.keyId && (
                  <div className="font-mono text-[10px] text-emerald-700">
                    Key ID: {yandexKeyInfo.keyId}
                  </div>
                )}
              </div>
            ) : (
              <div className="p-2.5 bg-slate-100 border border-slate-200 rounded-lg text-[11px] text-slate-600 flex items-start gap-2">
                <AlertTriangle className="w-3.5 h-3.5 text-slate-500 shrink-0 mt-0.5" />
                <span>Если вы используете постоянный API-ключ (выше), загрузка authorized_key.json не требуется.</span>
              </div>
            )}

            {yandexUploadResult && (
              <div className={`p-2 rounded-lg text-[11px] font-medium ${yandexUploadResult.ok ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'}`}>
                {yandexUploadResult.msg}
              </div>
            )}
          </div>

          {/* Путь к файлу authorized_key.json */}
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Путь к файлу ключа authorized_key.json на сервере
            </label>
            <div className="relative">
              <input
                type="text"
                value={yandexServiceAccountKeyFile}
                onChange={(e) => setYandexServiceAccountKeyFile(e.target.value)}
                placeholder="/app/keys/authorized_key.json"
                className="w-full px-3 py-2 pl-8 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono focus:ring-2 focus:ring-red-500 focus:bg-white focus:outline-hidden"
                id="yandex-key-file-input"
              />
              <Folder className="w-4 h-4 text-slate-400 absolute left-2.5 top-2.5" />
            </div>
          </div>

          {/* Кнопка проверки авторизации Yandex Cloud */}
          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              onClick={handleTestYandex}
              disabled={testingYandex}
              className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5"
              id="test-yandex-auth-btn"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${testingYandex ? 'animate-spin text-red-600' : ''}`} />
              {testingYandex ? 'Проверка...' : 'Проверить авторизацию Yandex'}
            </button>
            {yandexTestResult && (
              <span className={`text-[11px] font-medium ${yandexTestResult.ok ? 'text-emerald-700' : 'text-rose-700'}`}>
                {yandexTestResult.msg}
              </span>
            )}
          </div>

          {/* Дополнительные опции авторизации (раскрывающиеся) */}
          <div className="border-t border-slate-100 pt-2">
            <button
              type="button"
              onClick={() => setShowAdvancedYandex(!showAdvancedYandex)}
              className="text-[11px] text-slate-500 hover:text-slate-700 flex items-center gap-1 font-medium"
            >
              {showAdvancedYandex ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
              {showAdvancedYandex ? 'Скрыть дополнительные настройки' : 'Вставка RAW JSON авторизованного ключа'}
            </button>

            {showAdvancedYandex && (
              <div className="space-y-3 mt-3 pt-3 border-t border-slate-100">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    JSON авторизованного ключа (вставка содержимого)
                  </label>
                  <textarea
                    rows={3}
                    value={yandexServiceAccountKeyJson}
                    onChange={(e) => setYandexServiceAccountKeyJson(e.target.value)}
                    placeholder='{"id": "...", "service_account_id": "...", "private_key": "..."}'
                    className="w-full px-3 py-1.5 bg-slate-50 border border-slate-300 rounded-xl text-[11px] font-mono focus:ring-2 focus:ring-red-500 focus:bg-white focus:outline-hidden"
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        {/* 3. S3 / Yandex Object Storage */}
        {/* 3. Yandex Object Storage (для аудиозаписей SpeechKit) */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-2xs space-y-4" id="yandex-storage-card">
          <div className="flex items-center justify-between pb-3 border-b border-slate-100">
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-amber-50 text-amber-700 rounded-xl">
                <Database className="w-5 h-5" />
              </div>
              <div>
                <h4 className="font-bold text-slate-900 text-xs">Yandex Object Storage</h4>
                <p className="text-[11px] text-slate-500">Временный бакет для длинных аудиозаписей SpeechKit (≥ 1 МБ)</p>
              </div>
            </div>
            <span className="text-[10px] bg-amber-100 text-amber-800 font-bold px-2 py-0.5 rounded-full">
              SpeechKit S3
            </span>
          </div>

          <div className="p-3 bg-amber-50/70 border border-amber-200/80 rounded-xl text-[11px] text-amber-900 space-y-1">
            <p className="font-semibold flex items-center gap-1.5">
              <span>🎙️</span> Назначение: только для Yandex SpeechKit
            </p>
            <p className="text-amber-800 leading-relaxed">
              Сервис распознавания речи Yandex требует передачи файлов размером более 1 МБ через бакет Yandex Object Storage (URI вида <code className="bg-amber-100 px-1 rounded">s3://bucket/key</code>). Файл удаляется из бакета автоматически сразу после транскрибации.
            </p>
          </div>

          {/* Bucket Name & Endpoint */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Имя бакета Yandex (bucket_name)*
              </label>
              <input
                type="text"
                value={yandexStorageBucket}
                onChange={(e) => setYandexStorageBucket(e.target.value)}
                placeholder="lik28-speechkit-temp"
                className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono focus:ring-2 focus:ring-amber-500 focus:bg-white focus:outline-hidden"
                id="yandex-storage-bucket-input"
              />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Yandex S3 Endpoint*
              </label>
              <input
                type="text"
                value={yandexStorageEndpoint}
                onChange={(e) => setYandexStorageEndpoint(e.target.value)}
                placeholder="https://storage.yandexcloud.net"
                className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono focus:ring-2 focus:ring-amber-500 focus:bg-white focus:outline-hidden"
                id="yandex-storage-endpoint-input"
              />
            </div>
          </div>

          {/* Access Key ID & Secret Key */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Access Key ID (Yandex)*
              </label>
              <input
                type={showKeys ? 'text' : 'password'}
                value={yandexStorageAccessKey}
                onChange={(e) => setYandexStorageAccessKey(e.target.value)}
                placeholder="YCAJE..."
                className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono focus:ring-2 focus:ring-amber-500 focus:bg-white focus:outline-hidden"
                id="yandex-storage-access-key-input"
              />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Secret Key (Yandex)*
              </label>
              <input
                type={showKeys ? 'text' : 'password'}
                value={yandexStorageSecretKey}
                onChange={(e) => setYandexStorageSecretKey(e.target.value)}
                placeholder="••••••••"
                className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono focus:ring-2 focus:ring-amber-500 focus:bg-white focus:outline-hidden"
                id="yandex-storage-secret-key-input"
              />
            </div>
          </div>

          {/* Region */}
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Регион Yandex Storage
            </label>
            <input
              type="text"
              value={yandexStorageRegion}
              onChange={(e) => setYandexStorageRegion(e.target.value)}
              placeholder="ru-central1"
              className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono focus:ring-2 focus:ring-amber-500 focus:bg-white focus:outline-hidden"
              id="yandex-storage-region-input"
            />
          </div>

          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              onClick={handleTestYandexStorage}
              disabled={testingYandexStorage}
              className="px-3 py-1.5 bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5"
              id="test-yandex-storage-btn"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${testingYandexStorage ? 'animate-spin text-amber-600' : ''}`} />
              {testingYandexStorage ? 'Проверка...' : 'Проверить бакет Yandex Storage'}
            </button>
            {yandexStorageTestResult && (
              <span className={`text-[11px] font-medium ${yandexStorageTestResult.ok ? 'text-emerald-700' : 'text-rose-700'}`}>
                {yandexStorageTestResult.msg}
              </span>
            )}
          </div>
        </div>

        {/* 4. S3 Timeweb Cloud (для резервной копии базы данных 152-ФЗ) */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-2xs space-y-4" id="timeweb-s3-card">
          <div className="flex items-center justify-between pb-3 border-b border-slate-100">
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-cyan-50 text-cyan-700 rounded-xl">
                <Cloud className="w-5 h-5" />
              </div>
              <div>
                <h4 className="font-bold text-slate-900 text-xs">S3 Timeweb Cloud (Резервное хранилище 152-ФЗ)</h4>
                <p className="text-[11px] text-slate-500">Автономное хранение зашифрованных копий БД (data-store.enc)</p>
              </div>
            </div>
            <span className="text-[10px] bg-cyan-100 text-cyan-800 font-bold px-2 py-0.5 rounded-full">
              Бэкапы БД 152-ФЗ
            </span>
          </div>

          <div className="p-3 bg-cyan-50/70 border border-cyan-200/80 rounded-xl text-[11px] text-cyan-900 space-y-1">
            <p className="font-semibold flex items-center gap-1.5">
              <span>🛡️</span> Назначение: изолированное резервное копирование БД
            </p>
            <p className="text-cyan-800 leading-relaxed">
              Используется отдельно от Yandex Storage исключительно для безопасного создания и хранения резервных копий базы данных (зашифрованных по стандарту AES-256-GCM ключом STORE_ENCRYPTION_KEY).
            </p>
          </div>

          {/* Quick preset */}
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-bold text-slate-600">Пресет:</span>
            <button
              type="button"
              onClick={applyTimewebStoragePreset}
              className="px-2.5 py-1 text-[11px] font-bold rounded-lg border bg-cyan-600 text-white border-cyan-600 shadow-2xs transition-all hover:bg-cyan-700"
            >
              ★ Timeweb Cloud S3
            </button>
          </div>

          {/* Bucket Name & Endpoint */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Имя бакета Timeweb (bucket_name)*
              </label>
              <input
                type="text"
                value={s3BucketName}
                onChange={(e) => setS3BucketName(e.target.value)}
                placeholder="my-db-backups"
                className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono focus:ring-2 focus:ring-cyan-500 focus:bg-white focus:outline-hidden"
                id="timeweb-s3-bucket-name-input"
              />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Timeweb S3 Endpoint*
              </label>
              <input
                type="text"
                value={s3Endpoint}
                onChange={(e) => setS3Endpoint(e.target.value)}
                placeholder="https://s3.timeweb.cloud"
                className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono focus:ring-2 focus:ring-cyan-500 focus:bg-white focus:outline-hidden"
                id="timeweb-s3-endpoint-input"
              />
            </div>
          </div>

          {/* Access Key ID & Secret Key */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Access Key ID (Timeweb)*
              </label>
              <input
                type={showKeys ? 'text' : 'password'}
                value={s3AccessKey}
                onChange={(e) => setS3AccessKey(e.target.value)}
                placeholder="tw-s3-key-..."
                className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono focus:ring-2 focus:ring-cyan-500 focus:bg-white focus:outline-hidden"
                id="timeweb-s3-access-key-input"
              />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Secret Key (Timeweb)*
              </label>
              <input
                type={showKeys ? 'text' : 'password'}
                value={s3SecretKey}
                onChange={(e) => setS3SecretKey(e.target.value)}
                placeholder="••••••••"
                className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono focus:ring-2 focus:ring-cyan-500 focus:bg-white focus:outline-hidden"
                id="timeweb-s3-secret-key-input"
              />
            </div>
          </div>

          {/* Region & Key Prefix */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Регион S3
              </label>
              <input
                type="text"
                value={s3Region}
                onChange={(e) => setS3Region(e.target.value)}
                placeholder="ru-1"
                className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono focus:ring-2 focus:ring-cyan-500 focus:bg-white focus:outline-hidden"
                id="timeweb-s3-region-input"
              />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Префикс путей (Key Prefix)
              </label>
              <input
                type="text"
                value={s3KeyPrefix}
                onChange={(e) => setS3KeyPrefix(e.target.value)}
                placeholder="lik28/data/"
                className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono focus:ring-2 focus:ring-cyan-500 focus:bg-white focus:outline-hidden"
                id="timeweb-s3-prefix-input"
              />
            </div>
          </div>

          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              onClick={handleTestS3}
              disabled={testingS3}
              className="px-3 py-1.5 bg-cyan-50 hover:bg-cyan-100 text-cyan-800 border border-cyan-200 rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5"
              id="test-s3-connection-btn"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${testingS3 ? 'animate-spin text-cyan-600' : ''}`} />
              {testingS3 ? 'Тестирование...' : 'Проверить бакет Timeweb S3'}
            </button>
            {s3TestResult && (
              <span className={`text-[11px] font-medium ${s3TestResult.ok ? 'text-emerald-700' : 'text-rose-700'}`}>
                {s3TestResult.msg}
              </span>
            )}
          </div>

          {/* S3 Sync Status Component */}
          <S3SyncPanel />
        </div>

        {/* 152-ФЗ Шифрование: STORE_ENCRYPTION_KEY */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-2xs space-y-4 lg:col-span-2" id="encryption-key-card">
          <div className="flex items-center justify-between pb-3 border-b border-slate-100">
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-indigo-50 text-indigo-700 rounded-xl">
                <Shield className="w-5 h-5" />
              </div>
              <div>
                <h4 className="font-bold text-slate-900 text-xs">152-ФЗ Безопасность и шифрование данных (STORE_ENCRYPTION_KEY)</h4>
                <p className="text-[11px] text-slate-500">Симметричное шифрование AES-256-GCM для базы данных и записей</p>
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              {storeEncryptionKeyConfigured || storeEncryptionKey.length >= 32 ? (
                <span className="text-[10px] bg-emerald-100 text-emerald-800 font-bold px-2 py-0.5 rounded-full flex items-center gap-1">
                  <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                  AES-256-GCM Активен
                </span>
              ) : (
                <span className="text-[10px] bg-amber-100 text-amber-800 font-bold px-2 py-0.5 rounded-full flex items-center gap-1">
                  <AlertTriangle className="w-3 h-3 text-amber-600" />
                  Резервный ключ сервера
                </span>
              )}
            </div>
          </div>

          <div className="space-y-3">
            <div>
              <div className="flex justify-between items-center mb-1">
                <label className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
                  <Lock className="w-3.5 h-3.5 text-indigo-600" />
                  Ключ шифрования базы данных (STORE_ENCRYPTION_KEY)*
                </label>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowStoreEncryptionKey(!showStoreEncryptionKey)}
                    className="text-[11px] text-slate-500 hover:text-slate-800 flex items-center gap-1"
                  >
                    {showStoreEncryptionKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    {showStoreEncryptionKey ? 'Скрыть' : 'Показать'}
                  </button>
                  <button
                    type="button"
                    onClick={handleCopyEncryptionKey}
                    disabled={!storeEncryptionKey}
                    className="text-[11px] text-indigo-600 hover:text-indigo-800 flex items-center gap-1 disabled:opacity-40"
                  >
                    {copiedKey ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                    {copiedKey ? 'Скопировано!' : 'Копировать'}
                  </button>
                </div>
              </div>

              <div className="relative">
                <input
                  type={showStoreEncryptionKey ? 'text' : 'password'}
                  value={storeEncryptionKey}
                  onChange={(e) => setStoreEncryptionKey(e.target.value)}
                  placeholder="64-значный шестнадцатеричный ключ (например: 7f3b8c...)"
                  className="w-full px-3 py-2.5 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono focus:ring-2 focus:ring-indigo-500 focus:bg-white focus:outline-hidden tracking-wider"
                  id="store-encryption-key-input"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 mt-2">
                <p className="text-[11px] text-slate-500">
                  Требуется 256-битный ключ (64 шестнадцатеричных символа или строка длиной от 32 байт).
                </p>
                <button
                  type="button"
                  onClick={handleGenerateEncryptionKey}
                  className="px-3 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5"
                  id="generate-encryption-key-btn"
                >
                  <Zap className="w-3.5 h-3.5 text-indigo-600" />
                  Сгенерировать безопасный 256-битный ключ
                </button>
              </div>
            </div>

            <div className="bg-slate-50 p-3 rounded-xl border border-slate-200 text-[11px] text-slate-600 leading-relaxed">
              <span className="font-bold text-slate-800">🔒 Требования 152-ФЗ «О персональных данных»:</span> Все данные клиентов салона красоты «{salonName || DEFAULT_SALON_NAME}», телефонные номера, записи разговоров и аудиофайлы хранятся в зашифрованном виде. При переносе файла <code className="font-mono bg-white px-1 py-0.5 rounded border border-slate-200">data-store.enc</code> на другой сервер необходимо указать идентичный <code className="font-mono bg-white px-1 py-0.5 rounded border border-slate-200">STORE_ENCRYPTION_KEY</code>.
            </div>
          </div>
        </div>

        {/* 4. ВАТС Мегафон */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-2xs space-y-4">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between pb-3 border-b border-slate-100 gap-3">
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-green-50 text-green-700 rounded-xl">
                <Globe className="w-5 h-5" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h4 className="font-bold text-slate-900 text-xs">ВАТС Мегафон</h4>
                  <span className={`text-[10px] font-semibold uppercase px-2 py-0.5 rounded-md border ${
                    megafonApiVersion === 'rest_wcgp' 
                      ? 'bg-emerald-50 text-emerald-800 border-emerald-200' 
                      : 'bg-blue-50 text-blue-800 border-blue-200'
                  }`}>
                    {megafonApiVersion === 'rest_wcgp' ? 'REST CRM API (WCGP)' : 'JSON-RPC 2.0 (Классика)'}
                  </span>
                </div>
                <p className="text-[11px] text-slate-500">Автоматический импорт аудиозаписей звонков и двухсторонний обмен</p>
              </div>
            </div>
            <label className="flex items-center gap-2 text-xs font-bold text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={megafonPollingEnabled}
                onChange={(e) => setMegafonPollingEnabled(e.target.checked)}
                className="rounded-sm text-emerald-600 focus:ring-emerald-500 w-4 h-4"
              />
              Автоопрос
            </label>
          </div>

          {/* Переключатель протокола ВАТС Мегафон */}
          <div className="p-3 bg-slate-50 rounded-xl border border-slate-200/90 space-y-2">
            <label className="block text-xs font-bold text-slate-800">
              Переключатель версии протокола АТС:
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setMegafonApiVersion('json_rpc')}
                className={`p-3 rounded-xl text-left transition-all border flex flex-col gap-1 cursor-pointer ${
                  megafonApiVersion === 'json_rpc'
                    ? 'bg-white text-slate-900 border-indigo-400 shadow-xs ring-2 ring-indigo-200/60'
                    : 'bg-white/60 text-slate-600 border-slate-200 hover:bg-white'
                }`}
                id="btn-switch-megafon-json-rpc"
              >
                <div className="flex items-center justify-between">
                  <span className="font-bold text-xs text-slate-900 flex items-center gap-1.5">
                    <Radio className={`w-3.5 h-3.5 ${megafonApiVersion === 'json_rpc' ? 'text-indigo-600' : 'text-slate-400'}`} />
                    Версия 1: JSON-RPC 2.0 (Классика)
                  </span>
                  <span className="text-[9px] bg-slate-100 text-slate-600 px-1.5 py-0.2 rounded font-mono">
                    data-api.cp.megafon.ru
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 leading-relaxed">
                  Классическая версия. Работает через отчеты <code>get.mgf_calls</code>, API-токен и фоновый опрос.
                </p>
              </button>

              <button
                type="button"
                onClick={() => setMegafonApiVersion('rest_wcgp')}
                className={`p-3 rounded-xl text-left transition-all border flex flex-col gap-1 cursor-pointer ${
                  megafonApiVersion === 'rest_wcgp'
                    ? 'bg-white text-slate-900 border-emerald-400 shadow-xs ring-2 ring-emerald-200/60'
                    : 'bg-white/60 text-slate-600 border-slate-200 hover:bg-white'
                }`}
                id="btn-switch-megafon-rest-wcgp"
              >
                <div className="flex items-center justify-between">
                  <span className="font-bold text-xs text-slate-900 flex items-center gap-1.5">
                    <Radio className={`w-3.5 h-3.5 ${megafonApiVersion === 'rest_wcgp' ? 'text-emerald-600' : 'text-slate-400'}`} />
                    Версия 2: REST CRM API (WCGP)
                  </span>
                  <span className="text-[9px] bg-emerald-100 text-emerald-800 px-1.5 py-0.2 rounded font-mono font-bold">
                    По документации
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 leading-relaxed">
                  Новая версия. Мгновенные вебхуки (<code>history</code>, <code>event</code>, <code>contact</code>) и выгрузка CSV.
                </p>
              </button>
            </div>
          </div>

          {/* Конфигурация для Версии 1: JSON-RPC */}
          {megafonApiVersion === 'json_rpc' && (
            <div className="p-4 bg-slate-50/80 rounded-xl border border-slate-200 space-y-3">
              <div className="flex items-center justify-between font-bold text-slate-800 pb-2 border-b border-slate-200">
                <span>Параметры подключения JSON-RPC 2.0:</span>
                <span className="text-[10px] font-mono text-slate-500">{megafonApiUrl || 'https://data-api.cp.megafon.ru/v2.0'}</span>
              </div>

              {megafonLastPollingError && (
                <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800 space-y-1">
                  <div className="flex items-center justify-between gap-2 font-bold">
                    <span>{formatMegafonErrorClassLabel(megafonLastPollingErrorClass)}</span>
                    {megafonLastPollingErrorAt && (
                      <span className="text-[10px] font-normal text-rose-600">
                        {new Date(megafonLastPollingErrorAt).toLocaleString('ru-RU')}
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] leading-snug break-words">{megafonLastPollingError}</p>
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div className="md:col-span-2">
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    Адрес Data API 2.0 (MEGAFON_API_URL)
                  </label>
                  <input
                    type="text"
                    value={megafonApiUrl}
                    onChange={(e) => setMegafonApiUrl(e.target.value)}
                    placeholder="https://data-api.cp.megafon.ru/v2.0"
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    ID отчёта (report_id)
                  </label>
                  <input
                    type="number"
                    min={1}
                    value={megafonReportId}
                    onChange={(e) => setMegafonReportId(e.target.value)}
                    placeholder="133186"
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  Токен авторизации МегаФон Data API (MEGAFON_TOKEN)
                </label>
                <input
                  type={showKeys ? 'text' : 'password'}
                  value={megafonToken}
                  onChange={(e) => setMegafonToken(e.target.value)}
                  placeholder="Токен из раздела интеграции АТС МегаФон"
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs font-mono"
                />
              </div>

              {megafonLastCommunicationId && (
                <div className="text-[11px] text-slate-600 flex items-center justify-between bg-white px-3 py-1.5 rounded-lg border border-slate-200">
                  <span>Последняя метка опроса (max communication_id):</span>
                  <span className="font-mono font-semibold text-slate-800">{megafonLastCommunicationId}</span>
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Логин ЛК Мегафон</label>
                  <input
                    type="text"
                    value={megafonLkLogin}
                    onChange={(e) => setMegafonLkLogin(e.target.value)}
                    placeholder="+79..."
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Пароль ЛК Мегафон</label>
                  <input
                    type={showKeys ? 'text' : 'password'}
                    value={megafonLkPassword}
                    onChange={(e) => setMegafonLkPassword(e.target.value)}
                    placeholder="••••••••"
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs"
                  />
                </div>
              </div>

              {/* Ручной опрос за период */}
              <div className="bg-white p-3 rounded-xl border border-slate-200 space-y-2">
                <span className="text-[11px] font-bold text-slate-700 block">
                  Импорт звонков МегаФон за диапазон дат (get.mgf_calls):
                </span>
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div>
                    <span className="text-[10px] text-slate-500">С:</span>
                    <input
                      type="datetime-local"
                      value={fromDate}
                      onChange={(e) => setFromDate(e.target.value)}
                      className="w-full p-1.5 bg-slate-50 border border-slate-300 rounded-lg text-[11px]"
                    />
                  </div>
                  <div>
                    <span className="text-[10px] text-slate-500">По:</span>
                    <input
                      type="datetime-local"
                      value={toDate}
                      onChange={(e) => setToDate(e.target.value)}
                      className="w-full p-1.5 bg-slate-50 border border-slate-300 rounded-lg text-[11px]"
                    />
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleManualPeriodSync}
                  disabled={syncingPeriod}
                  className="w-full py-1.5 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 rounded-lg text-xs font-bold text-indigo-700 transition-colors flex items-center justify-center gap-1.5"
                >
                  <Calendar className="w-3.5 h-3.5" />
                  {syncingPeriod ? 'Загрузка звонков...' : 'Запустить импорт за период'}
                </button>
                {syncPeriodResult && (
                  <p
                    className={`text-[11px] text-center font-medium ${
                      syncPeriodResult.ok ? 'text-emerald-700' : 'text-rose-700'
                    }`}
                  >
                    {!syncPeriodResult.ok && syncPeriodResult.errorClass
                      ? `[${formatMegafonErrorClassLabel(syncPeriodResult.errorClass)}] `
                      : ''}
                    {syncPeriodResult.text}
                  </p>
                )}
              </div>
            </div>
          )}

          {/* Конфигурация для Версии 2: REST CRM API (WCGP) */}
          {megafonApiVersion === 'rest_wcgp' && (
            <div className="space-y-4">
              <div className="p-4 bg-emerald-50/50 rounded-xl border border-emerald-200 space-y-3">
                <div className="flex items-center justify-between font-bold text-slate-800 pb-2 border-b border-emerald-200/80">
                  <span className="flex items-center gap-1.5 text-emerald-950 font-bold">
                    <Globe className="w-4 h-4 text-emerald-600" />
                    Параметры REST API Виртуальной АТС (WCGP):
                  </span>
                  <span className="text-[10px] font-mono text-emerald-800 bg-emerald-100 px-2 py-0.5 rounded font-semibold">
                    crmapi/v1 или /sys/crm_api.wcgp
                  </span>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">
                      Адрес API или домен Виртуальной АТС:
                    </label>
                    <input
                      type="text"
                      value={megafonRestDomain}
                      onChange={(e) => setMegafonRestDomain(e.target.value)}
                      placeholder="https://vatsXXXXX.megapbx.ru/crmapi/v1 или vatsXXXXX.megapbx.ru"
                      className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs font-mono"
                      id="input-megafon-rest-domain"
                    />
                    <p className="text-[10px] text-slate-500 mt-1">
                      Поддерживается полный URL из кабинета ВАТС (<code>https://vatsXXXXX.megapbx.ru/crmapi/v1</code>) или домен.
                    </p>
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">
                      Ключ (token) Виртуальной АТС:
                    </label>
                    <input
                      type={showKeys ? 'text' : 'password'}
                      value={megafonRestToken}
                      onChange={(e) => setMegafonRestToken(e.target.value)}
                      placeholder="Ключ авторизации из ЛК ВАТС..."
                      className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs font-mono"
                      id="input-megafon-rest-token"
                    />
                    <p className="text-[10px] text-slate-500 mt-1">
                      Ключ авторизации из раздела интеграции АТС Мегафон.
                    </p>
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block text-xs font-bold text-slate-700">
                      Ключ для авторизации в CRM (crm_token):
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        const token = Array.from(window.crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
                        setMegafonCrmToken(token);
                      }}
                      className="text-[10px] text-emerald-700 hover:underline font-semibold"
                    >
                      Сгенерировать случайный токен
                    </button>
                  </div>
                  <input
                    type={showKeys ? 'text' : 'password'}
                    value={megafonCrmToken}
                    onChange={(e) => setMegafonCrmToken(e.target.value)}
                    placeholder="Токен для валидации входящих вебхуков от Мегафон..."
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs font-mono"
                    id="input-megafon-crm-token"
                  />
                  <p className="text-[10px] text-slate-500 mt-1">
                    Этот же токен укажите в поле «Ключ для авторизации в CRM» в веб-кабинете Мегафон.
                  </p>
                </div>

                {/* Проверка связи с ВАТС Мегафон */}
                <div className="pt-2 border-t border-emerald-200/70">
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={handleTestWcgpConnection}
                      disabled={testingWcgp}
                      className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold transition-all shadow-xs flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                      id="btn-test-wcgp-connection"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${testingWcgp ? 'animate-spin' : ''}`} />
                      {testingWcgp ? 'Проверка соединения...' : 'Проверить связь с ВАТС (список сотрудников)'}
                    </button>

                    {wcgpTestResult && (
                      <div className="flex flex-col gap-1 w-full sm:w-auto">
                        <span className={`text-[11px] font-semibold px-2.5 py-1 rounded-md ${
                          wcgpTestResult.ok ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'
                        }`}>
                          {wcgpTestResult.message}
                        </span>
                        {wcgpTestResult.tip && (
                          <p className="text-[10px] text-amber-700 bg-amber-50 p-2 rounded border border-amber-200 leading-relaxed max-w-xl">
                            💡 <strong>Пояснение:</strong> {wcgpTestResult.tip}
                          </p>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Список сотрудников, если загружен */}
                  {wcgpTestResult?.accounts && wcgpTestResult.accounts.length > 0 && (
                    <div className="mt-2.5 p-3 bg-white rounded-lg border border-emerald-200 space-y-1.5 max-h-40 overflow-y-auto">
                      <div className="font-bold text-slate-800 text-[11px] flex items-center gap-1">
                        <Users className="w-3.5 h-3.5 text-emerald-600" />
                        Сотрудники в АТС Мегафон ({wcgpTestResult.accounts.length}):
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                        {wcgpTestResult.accounts.map((acc: any, idx: number) => (
                          <div key={idx} className="p-1.5 bg-slate-50 rounded border border-slate-100 text-[11px] flex items-center justify-between">
                            <span className="font-medium text-slate-800">{acc.realName || acc.name}</span>
                            <span className="font-mono text-[10px] text-slate-500 bg-white px-1.5 py-0.5 rounded border border-slate-200">
                              {acc.ext ? `доб. ${acc.ext}` : (acc.telnum || acc.name)}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Адрес Webhook для веб-кабинета Мегафон */}
              <div className="p-4 bg-slate-50 rounded-xl border border-slate-200 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-slate-800 text-xs flex items-center gap-1.5">
                    <Key className="w-4 h-4 text-indigo-600" />
                    Webhook URL для настройки в веб-кабинете Мегафон ВАТС:
                  </span>
                  <button
                    type="button"
                    onClick={() => handleCopyWebhookUrl('/crm_integration.php')}
                    className="px-2.5 py-1 bg-white hover:bg-slate-100 text-indigo-700 border border-slate-200 rounded-md text-[11px] font-semibold flex items-center gap-1 transition-all cursor-pointer"
                    id="btn-copy-wcgp-webhook-url"
                  >
                    {copiedWebhook ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                    {copiedWebhook ? 'Скопировано!' : 'Скопировать URL'}
                  </button>
                </div>

                <div className="p-2 bg-white rounded-lg border border-slate-200 font-mono text-[11px] text-indigo-900 break-all select-all">
                  {typeof window !== 'undefined' ? `${window.location.origin}/crm_integration.php` : '/crm_integration.php'}
                </div>

                <p className="text-[11px] text-slate-500 leading-relaxed">
                  Скопируйте этот URL и вставьте в поле <b>«Адрес вашей CRM»</b> в личном кабинете Виртуальной АТС Мегафон. Также поддерживаются адреса <code>/api/calls/webhook</code> и <code>/api/vats/webhook</code>.
                </p>
              </div>

              {/* Ручная выгрузка истории звонков по REST (cmd=history CSV) */}
              <div className="p-4 bg-white rounded-xl border border-slate-200 space-y-2.5">
                <div className="flex items-center justify-between font-bold text-slate-800 text-xs">
                  <span className="flex items-center gap-1.5">
                    <Calendar className="w-4 h-4 text-slate-500" />
                    Выгрузка истории звонков из ВАТС (команда cmd=history CSV):
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={megafonRestPollingPeriod}
                    onChange={(e: any) => setMegafonRestPollingPeriod(e.target.value)}
                    className="p-1.5 bg-slate-50 border border-slate-300 rounded-lg text-xs font-medium"
                    id="select-megafon-rest-period"
                  >
                    <option value="today">Сегодня (today)</option>
                    <option value="yesterday">Вчера (yesterday)</option>
                    <option value="this_week">Текущая неделя (this_week)</option>
                    <option value="last_week">Прошлая неделя (last_week)</option>
                    <option value="this_month">Текущий месяц (this_month)</option>
                    <option value="last_month">Прошлый месяц (last_month)</option>
                  </select>

                  <button
                    type="button"
                    onClick={handleFetchWcgpHistory}
                    disabled={syncingWcgpHistory}
                    className="px-3.5 py-1.5 bg-slate-800 hover:bg-slate-900 text-white rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                    id="btn-fetch-wcgp-history"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${syncingWcgpHistory ? 'animate-spin' : ''}`} />
                    {syncingWcgpHistory ? 'Загрузка истории...' : 'Выгрузить звонки по REST (CSV)'}
                  </button>
                </div>

                {wcgpHistoryResult && (
                  <p className={`text-[11px] font-medium p-2 rounded border ${
                    wcgpHistoryResult.startsWith('Ошибка') 
                      ? 'bg-rose-50 border-rose-200 text-rose-800' 
                      : 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  }`}>
                    {wcgpHistoryResult}
                  </p>
                )}
              </div>

              {/* Тестовый вызов из CRM (команда cmd=makeCall) */}
              <div className="p-4 bg-slate-50 rounded-xl border border-slate-200 space-y-2.5">
                <div className="flex items-center gap-1.5 font-bold text-slate-800 text-xs">
                  <PhoneCall className="w-4 h-4 text-emerald-600" />
                  Тестирование исходящего звонка из CRM (команда makeCall):
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                  <div>
                    <label className="block text-[11px] text-slate-600 mb-0.5">Логин сотрудника в АТС:</label>
                    <input
                      type="text"
                      value={testCallUser}
                      onChange={(e) => setTestCallUser(e.target.value)}
                      placeholder="Например: andy или 701"
                      className="w-full p-2 bg-white border border-slate-300 rounded-lg text-xs"
                      id="input-test-call-user"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-600 mb-0.5">Номер телефона клиента:</label>
                    <input
                      type="text"
                      value={testCallPhone}
                      onChange={(e) => setTestCallPhone(e.target.value)}
                      placeholder="+79..."
                      className="w-full p-2 bg-white border border-slate-300 rounded-lg text-xs font-mono"
                      id="input-test-call-phone"
                    />
                  </div>
                </div>

                <button
                  type="button"
                  onClick={handleMakeTestCall}
                  disabled={makingCall || !testCallUser || !testCallPhone}
                  className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                  id="btn-test-make-call"
                >
                  <PhoneCall className={`w-3.5 h-3.5 ${makingCall ? 'animate-pulse' : ''}`} />
                  {makingCall ? 'Инициация...' : 'Совершить тестовый вызов (makeCall)'}
                </button>

                {makeCallResult && (
                  <p className={`text-[11px] font-medium p-2 rounded border ${
                    makeCallResult.ok ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-rose-50 border-rose-200 text-rose-800'
                  }`}>
                    {makeCallResult.message}
                  </p>
                )}
              </div>
            </div>
          )}

          {/* Настройка автоопроса АТС и регулировка интервала */}
          <div className="p-3.5 bg-emerald-50/70 rounded-xl border border-emerald-200 space-y-2.5">
            <div className="flex items-center justify-between">
              <label className="flex items-center gap-2 text-xs font-bold text-slate-800 cursor-pointer">
                <input
                  type="checkbox"
                  checked={megafonPollingEnabled}
                  onChange={(e) => setMegafonPollingEnabled(e.target.checked)}
                  className="rounded-sm text-emerald-600 focus:ring-emerald-500 w-4 h-4"
                  id="megafon-auto-poll-checkbox"
                />
                <span>Автоматический регулярный опрос АТС Мегафон</span>
              </label>
              <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                megafonPollingEnabled ? 'bg-emerald-200 text-emerald-800' : 'bg-slate-200 text-slate-600'
              }`}>
                {megafonPollingEnabled ? 'Включен' : 'Выключен'}
              </span>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-xs font-semibold text-slate-700 flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5 text-emerald-600" />
                  Интервал фонового опроса АТС:
                </label>
                <span className="text-xs font-bold text-emerald-700 font-mono">
                  {megafonPollingIntervalMinutes} мин.
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center gap-1">
                  <input
                    type="number"
                    min="1"
                    max="1440"
                    value={megafonPollingIntervalMinutes}
                    onChange={(e) => setMegafonPollingIntervalMinutes(Math.max(1, parseInt(e.target.value, 10) || 15))}
                    className="w-20 px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs font-bold text-slate-800 focus:ring-2 focus:ring-emerald-500 focus:outline-hidden"
                    id="megafon-polling-interval-input"
                  />
                  <span className="text-xs text-slate-500 font-medium">мин.</span>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {[5, 10, 15, 30, 60].map((mins) => (
                    <button
                      key={mins}
                      type="button"
                      onClick={() => setMegafonPollingIntervalMinutes(mins)}
                      className={`px-2.5 py-1 text-[11px] rounded-lg font-semibold transition-all cursor-pointer ${
                        megafonPollingIntervalMinutes === mins
                          ? 'bg-emerald-600 text-white shadow-3xs'
                          : 'bg-white hover:bg-emerald-100 text-slate-700 border border-slate-200'
                      }`}
                    >
                      {mins} мин{mins === 15 ? ' (рек.)' : ''}
                    </button>
                  ))}
                </div>
              </div>
              <p className="text-[10px] text-slate-500 mt-1.5 leading-relaxed">
                Сервер автоматически обращается к API АТС Мегафон каждые {megafonPollingIntervalMinutes} мин. и загружает новые звонки.
              </p>
            </div>
          </div>
        </div>

        {/* 5. ВКонтакте (VK API) */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-2xs space-y-4">
          <div className="flex items-center justify-between pb-3 border-b border-slate-100">
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-blue-50 text-blue-700 rounded-xl">
                <MessageCircle className="w-5 h-5" />
              </div>
              <div>
                <h4 className="font-bold text-slate-900 text-xs">ВКонтакте (Уведомления управляющих)</h4>
                <p className="text-[11px] text-slate-500">Оповещение о конфликтах и низких оценках</p>
              </div>
            </div>
            <label className="flex items-center gap-2 text-xs font-bold text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={vkEnabled}
                onChange={(e) => setVkEnabled(e.target.checked)}
                className="rounded-sm text-blue-600 focus:ring-blue-500 w-4 h-4"
              />
              Включено
            </label>
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">Токен сообщества VK (VK_TOKEN)</label>
            <input
              type={showKeys ? 'text' : 'password'}
              value={vkToken}
              onChange={(e) => setVkToken(e.target.value)}
              placeholder="vk1.a.w..."
              className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono"
            />
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">ID чата или диалога (VK_CHAT_ID)</label>
            <input
              type="text"
              value={vkChatId}
              onChange={(e) => setVkChatId(e.target.value)}
              placeholder="2000000045 или ID пользователя"
              className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono"
            />
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">Шаблон сообщения</label>
            <textarea
              rows={3}
              value={vkTemplate}
              onChange={(e) => setVkTemplate(e.target.value)}
              className="w-full px-3 py-1.5 bg-slate-50 border border-slate-300 rounded-xl text-[11px] font-mono"
            />
            <p className="mt-1 text-[10px] text-slate-500">
              Переменная <code className="bg-slate-100 px-1 rounded text-sky-700 font-semibold">{'{short_summary}'}</code> — краткий пересказ диалога (включается в каждое сообщение VK обязательно, даже если не указана в шаблоне).
            </p>
          </div>

          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              onClick={handleTestVk}
              disabled={testingVk}
              className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5"
            >
              <MessageCircle className="w-3.5 h-3.5 text-blue-600" />
              {testingVk ? 'Отправка...' : 'Отправить тестовое сообщение'}
            </button>
            {vkTestResult && (
              <span className={`text-[11px] font-medium ${vkTestResult.ok ? 'text-emerald-700' : 'text-rose-700'}`}>
                {vkTestResult.msg}
              </span>
            )}
          </div>

          {/* Ежедневная автовыгрузка показателей в VK (после 21:00) */}
          <div className="mt-3 pt-3 border-t border-slate-100 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <BarChart3 className="w-4 h-4 text-blue-600" />
                <div>
                  <h5 className="text-xs font-bold text-slate-800">Ежедневная сводка показателей в VK (после 21:00)</h5>
                  <p className="text-[11px] text-slate-500">
                    Звонки, пропущенные, записи по видам услуг, мастерам и оценки администраторов (обезличено по 152-ФЗ)
                  </p>
                </div>
              </div>
              <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 cursor-pointer shrink-0">
                <input
                  type="checkbox"
                  checked={vkDailyReportEnabled}
                  onChange={(e) => setVkDailyReportEnabled(e.target.checked)}
                  className="rounded-sm text-blue-600 focus:ring-blue-500 w-4 h-4"
                />
                Авто после 21:00
              </label>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">
                  Время автоотправки ({salonTimeZone === 'Europe/Samara' ? 'UTC+4, Самара' : salonTimeZone})
                </label>
                <select
                  value={vkDailyReportTime}
                  onChange={(e) => setVkDailyReportTime(e.target.value)}
                  className="w-full px-3 py-1.5 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono"
                >
                  <option value="21:00">21:00</option>
                  <option value="21:05">21:05 (по умолчанию)</option>
                  <option value="21:15">21:15</option>
                  <option value="21:30">21:30</option>
                  <option value="22:00">22:00</option>
                  <option value="22:30">22:30</option>
                  <option value="23:00">23:00</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">
                  Дата для ручной выгрузки / предпросмотра
                </label>
                <input
                  type="date"
                  value={dailyVkDate}
                  onChange={(e) => setDailyVkDate(e.target.value)}
                  className="w-full px-3 py-1.5 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono"
                />
              </div>
            </div>

            {(vkLastDailyReportSentAt || vkLastDailyReportError) && (
              <div className="text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 space-y-0.5">
                {vkLastDailyReportSentAt && (
                  <p>
                    Последняя выгрузка: <span className="font-semibold text-slate-800">{vkLastDailyReportDate || '—'}</span>{' '}
                    ({new Date(vkLastDailyReportSentAt).toLocaleString('ru-RU', { timeZone: salonTimeZone || 'Europe/Samara' })})
                  </p>
                )}
                {vkLastDailyReportError && (
                  <p className="text-rose-700 font-medium">Последняя ошибка: {vkLastDailyReportError}</p>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleSendDailyVkNow}
                disabled={sendingDailyVk}
                className="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5"
              >
                <Send className="w-3.5 h-3.5" />
                {sendingDailyVk ? 'Выгрузка...' : 'Выгрузить итоги дня в VK сейчас'}
              </button>
              <button
                type="button"
                onClick={handlePreviewDailyVk}
                disabled={loadingDailyVkPreview}
                className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5"
              >
                <Eye className="w-3.5 h-3.5 text-slate-600" />
                {loadingDailyVkPreview ? 'Загрузка...' : 'Предпросмотр отчёта'}
              </button>
              {dailyVkResult && (
                <span className={`text-[11px] font-medium ${dailyVkResult.ok ? 'text-emerald-700' : 'text-rose-700'}`}>
                  {dailyVkResult.msg}
                </span>
              )}
            </div>

            {dailyVkPreview && (
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-3">
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-[11px] font-bold text-slate-700">Предпросмотр сообщения VK</span>
                  <button
                    type="button"
                    onClick={() => setDailyVkPreview(null)}
                    className="text-[11px] text-slate-500 hover:text-slate-700"
                  >
                    Скрыть
                  </button>
                </div>
                <pre className="whitespace-pre-wrap text-[11px] text-slate-800 font-sans leading-relaxed">
                  {dailyVkPreview}
                </pre>
              </div>
            )}
          </div>
        </div>

        {/* 6. YClients & 152-ФЗ TTL */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-2xs space-y-4">
          <div className="flex items-center justify-between pb-3 border-b border-slate-100">
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-indigo-50 text-indigo-700 rounded-xl">
                <Calendar className="w-5 h-5" />
              </div>
              <div>
                <h4 className="font-bold text-slate-900 text-xs">YClients (чтение мастеров) & Политика очистки 152-ФЗ</h4>
                <p className="text-[11px] text-slate-500">Только чтение списка мастеров салона — запись в YClients не производится</p>
              </div>
            </div>
            <label className="flex items-center gap-1.5 text-[11px] font-medium text-slate-600 cursor-pointer">
              <input
                type="checkbox"
                checked={yclientsEnabled}
                onChange={(e) => setYclientsEnabled(e.target.checked)}
                className="w-3.5 h-3.5 rounded text-indigo-600"
              />
              Активно
            </label>
          </div>

          <div className="bg-amber-50/70 border border-amber-200/80 rounded-xl px-3 py-2 text-[11px] text-amber-900">
            <strong>Режим только чтения + ежедневное обновление в 08:00:</strong> приложение аутентифицируется по логину и паролю (+ <code className="font-mono">YCLIENTS_PARTNER_TOKEN</code>), читает список мастеров (<code className="font-mono">GET /staff/&#123;salonId&#125;</code>) ежедневно в 08:00 по времени салона и автоматически подставляет его в системный промпт с приоритетом над резервным списком. Запись в YClients отключена.
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">ID салона «{salonName || DEFAULT_SALON_NAME}» (YCLIENTS_SALON_ID)</label>
              <input
                type="text"
                value={yclientsSalonId}
                onChange={(e) => setYclientsSalonId(e.target.value)}
                placeholder="например, 987654"
                className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono"
              />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">Логин YClients (YCLIENTS_LOGIN)</label>
              <input
                type="text"
                value={yclientsLogin}
                onChange={(e) => setYclientsLogin(e.target.value)}
                placeholder="телефон или email"
                className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono"
              />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">Пароль YClients (YCLIENTS_PASSWORD)</label>
              <input
                type={showKeys ? 'text' : 'password'}
                value={yclientsPassword}
                onChange={(e) => setYclientsPassword(e.target.value)}
                placeholder="Пароль учетной записи YClients"
                className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono"
              />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">Partner Token (YCLIENTS_PARTNER_TOKEN)</label>
              <input
                type={showKeys ? 'text' : 'password'}
                value={yclientsPartnerToken}
                onChange={(e) => setYclientsPartnerToken(e.target.value)}
                placeholder="Партнерский токен YClients API"
                className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              onClick={handleTestYclients}
              disabled={testingYclients}
              className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5"
            >
              <Calendar className="w-3.5 h-3.5 text-indigo-600" />
              {testingYclients ? 'Чтение мастеров...' : 'Проверить чтение мастеров'}
            </button>
            {yclientsTestResult && (
              <span className={`text-[11px] font-medium ${yclientsTestResult.ok ? 'text-emerald-700' : 'text-rose-700'}`}>
                {yclientsTestResult.msg}
                {yclientsTestResult.ok && yclientsTestResult.masters && yclientsTestResult.masters.length > 0 && (
                  <span className="text-slate-600 font-normal">
                    {' '}({yclientsTestResult.masters.slice(0, 8).join(', ')}{yclientsTestResult.masters.length > 8 ? '…' : ''})
                  </span>
                )}
              </span>
            )}
          </div>

          <div className="bg-slate-50 p-3 rounded-xl border border-slate-200 space-y-2">
            <span className="text-[11px] font-bold text-slate-800 flex items-center gap-1.5">
              <Shield className="w-3.5 h-3.5 text-emerald-600" />
              Сроки хранения персональных данных (152-ФЗ):
            </span>
            <div className="grid grid-cols-3 gap-2 text-xs">
              <div>
                <span className="text-[10px] text-slate-500">Аудио (дни):</span>
                <input
                  type="number"
                  min={1}
                  value={ttlAudioDays}
                  onChange={(e) => setTtlAudioDays(parseInt(e.target.value, 10) || 14)}
                  className="w-full p-1.5 bg-white border border-slate-300 rounded-lg text-xs"
                />
              </div>
              <div>
                <span className="text-[10px] text-slate-500">Транскрипт:</span>
                <input
                  type="number"
                  min={1}
                  value={ttlTranscriptDays}
                  onChange={(e) => setTtlTranscriptDays(parseInt(e.target.value, 10) || 30)}
                  className="w-full p-1.5 bg-white border border-slate-300 rounded-lg text-xs"
                />
              </div>
              <div>
                <span className="text-[10px] text-slate-500">Полный отчет:</span>
                <input
                  type="number"
                  min={1}
                  value={ttlFullDeleteDays}
                  onChange={(e) => setTtlFullDeleteDays(parseInt(e.target.value, 10) || 90)}
                  className="w-full p-1.5 bg-white border border-slate-300 rounded-lg text-xs"
                />
              </div>
            </div>

            <button
              type="button"
              onClick={handleRunCleanupNow}
              disabled={runningCleanup}
              className="w-full py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded-lg text-xs font-bold transition-colors flex items-center justify-center gap-1.5 mt-2"
            >
              <Trash2 className="w-3.5 h-3.5" />
              {runningCleanup ? 'Выполняется очистка...' : 'Запустить очистку ПДн прямо сейчас'}
            </button>
            {cleanupResult && (
              <p className="text-[10px] text-emerald-700 font-medium text-center">
                Удалено: аудио {cleanupResult.audioDeleted ?? 0}, стенограмм {cleanupResult.transcriptsPurged ?? 0}
              </p>
            )}
          </div>
        </div>

      </div>

      {/* Sticky Bottom Save Bar */}
      <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-xs flex justify-between items-center sticky bottom-3">
        <span className="text-xs text-slate-500">
          Изменения вступают в силу немедленно после сохранения
        </span>
        <button
          type="submit"
          disabled={saving}
          className="px-6 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-400 text-white font-bold text-xs rounded-xl shadow-xs transition-all flex items-center gap-2"
        >
          <Save className="w-4 h-4" />
          {saving ? 'Сохранение...' : 'Сохранить все изменения'}
        </button>
      </div>
    </form>
  );
}
