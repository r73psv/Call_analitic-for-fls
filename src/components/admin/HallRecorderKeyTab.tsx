/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  KeyRound,
  Lock,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { HallAudioSource } from '../../types.js';

interface HallRecorderKeyStatus {
  configured: boolean;
  keyInfo: {
    keyId: string;
    prefix: string;
    permissions: string[];
    enabled: boolean;
    hallId: string;
    deviceId: string;
    defaultHallSource: HallAudioSource;
    createdAt: string;
    lastUsedAt: string | null;
    uploadCount: number;
  } | null;
  s3UploadConfig: {
    bucketName: string;
    endpoint: string;
    inboxPrefix: string;
    hallS3UploadKeyId: string;
    hasSecretKey: boolean;
  };
  iamPolicyJson: string;
}

interface IssuedKeyResult {
  plainKeyId: string;
  plainSecretKey: string;
  prefix: string;
  endpointPath: string;
}

interface HallRecorderKeyTabProps {
  authToken?: string | null;
  onConfigUpdated?: () => void;
}

export function HallRecorderKeyTab({ authToken, onConfigUpdated }: HallRecorderKeyTabProps) {
  const [status, setStatus] = useState<HallRecorderKeyStatus | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const [issueHallId, setIssueHallId] = useState<string>('hall-1');
  const [issueDeviceId, setIssueDeviceId] = useState<string>('phone-recorder-01');
  const [issueSource, setIssueSource] = useState<HallAudioSource>('dictaphone');
  const [issuePrefix, setIssuePrefix] = useState<string>('hall-inbox/');
  const [issuing, setIssuing] = useState<boolean>(false);
  const [issuedSecretOnce, setIssuedSecretOnce] = useState<IssuedKeyResult | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);

  const [s3KeyId, setS3KeyId] = useState<string>('');
  const [s3SecretKey, setS3SecretKey] = useState<string>('');
  const [s3InboxPrefix, setS3InboxPrefix] = useState<string>('hall-inbox/');
  const [savingS3, setSavingS3] = useState<boolean>(false);
  const [verifyingS3, setVerifyingS3] = useState<boolean>(false);
  const [s3ProbeResult, setS3ProbeResult] = useState<{
    checkedAt: string;
    s3Configured: boolean;
    conditionalWriteSupported: boolean | null;
    conditionalWriteStatusCode?: number | null;
    versioningSupported: boolean | null;
    versioningStatus: string;
    protectionSummary: string;
  } | null>(null);

  const buildHeaders = (withJson = false): Record<string, string> => {
    const h: Record<string, string> = {
      'x-user-role': 'admin',
    };
    if (authToken) h['Authorization'] = `Bearer ${authToken}`;
    if (withJson) h['Content-Type'] = 'application/json';
    return h;
  };

  const fetchStatus = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/admin/hall-recorder-key', {
        headers: buildHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error || `Ошибка загрузки настроек (${res.status})`);
        return;
      }
      const typed = data as HallRecorderKeyStatus;
      setStatus(typed);
      setS3KeyId(typed.s3UploadConfig.hallS3UploadKeyId || '');
      setS3InboxPrefix(typed.s3UploadConfig.inboxPrefix || 'hall-inbox/');
      setIssuePrefix(typed.s3UploadConfig.inboxPrefix || 'hall-inbox/');
      if (typed.keyInfo?.hallId) setIssueHallId(typed.keyInfo.hallId);
      if (typed.keyInfo?.deviceId) setIssueDeviceId(typed.keyInfo.deviceId);
      if (typed.keyInfo?.defaultHallSource) setIssueSource(typed.keyInfo.defaultHallSource);
    } catch (err: any) {
      setError(err?.message || 'Ошибка соединения с сервером.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchStatus();
  }, [authToken]);

  const handleCopy = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(label);
      setTimeout(() => setCopiedField(null), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleIssueKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (issuing) return;
    setIssuing(true);
    setError(null);
    setSuccessMsg(null);
    try {
      const res = await fetch('/api/admin/hall-recorder-key/issue', {
        method: 'POST',
        headers: buildHeaders(true),
        body: JSON.stringify({
          hallId: issueHallId.trim(),
          deviceId: issueDeviceId.trim(),
          defaultHallSource: issueSource,
          prefix: issuePrefix.trim() || 'hall-inbox/',
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error || `Ошибка выпуска ключа (${res.status})`);
        return;
      }
      setIssuedSecretOnce({
        plainKeyId: data.plainKeyId,
        plainSecretKey: data.plainSecretKey,
        prefix: data.prefix,
        endpointPath: data.endpointPath || '/api/hall/recorder/upload',
      });
      setSuccessMsg('Выдан новый write-only ключ рекордера (152-ФЗ). Скопируйте секрет — повторно он показан не будет.');
      await fetchStatus();
      onConfigUpdated?.();
    } catch (err: any) {
      setError(err?.message || 'Ошибка выпуска ключа.');
    } finally {
      setIssuing(false);
    }
  };

  const handleRevokeKey = async () => {
    if (!window.confirm('Отозвать текущий ключ телефона-рекордера? Загрузки со старым ключом сразу прекратятся.')) {
      return;
    }
    setError(null);
    setSuccessMsg(null);
    try {
      const res = await fetch('/api/admin/hall-recorder-key', {
        method: 'DELETE',
        headers: buildHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error || `Ошибка отзыва (${res.status})`);
        return;
      }
      setIssuedSecretOnce(null);
      setSuccessMsg('Ключ рекордера отозван.');
      await fetchStatus();
      onConfigUpdated?.();
    } catch (err: any) {
      setError(err?.message || 'Ошибка отзыва ключа.');
    }
  };

  const handleSaveS3SubKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingS3) return;
    setSavingS3(true);
    setError(null);
    setSuccessMsg(null);
    try {
      const res = await fetch('/api/admin/hall-recorder-key/save-s3', {
        method: 'POST',
        headers: buildHeaders(true),
        body: JSON.stringify({
          hallS3UploadKeyId: s3KeyId.trim(),
          ...(s3SecretKey.trim() ? { hallS3UploadSecretKey: s3SecretKey.trim() } : {}),
          hallInboxPrefix: s3InboxPrefix.trim() || 'hall-inbox/',
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error || `Ошибка сохранения (${res.status})`);
        return;
      }
      setS3SecretKey('');
      setSuccessMsg('Настройки ограниченного S3-ключа и префикса hall-inbox/ сохранены.');
      await fetchStatus();
      onConfigUpdated?.();
    } catch (err: any) {
      setError(err?.message || 'Ошибка сохранения настроек S3.');
    } finally {
      setSavingS3(false);
    }
  };

  const handleVerifyS3Protection = async () => {
    if (verifyingS3) return;
    setVerifyingS3(true);
    setError(null);
    try {
      const res = await fetch('/api/admin/hall-recorder-key/verify-s3-protection', {
        method: 'POST',
        headers: buildHeaders(true),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error || `Ошибка проверки S3 (${res.status})`);
        return;
      }
      setS3ProbeResult(data);
    } catch (err: any) {
      setError(err?.message || 'Ошибка проверки S3-защиты.');
    } finally {
      setVerifyingS3(false);
    }
  };

  return (
    <div className="space-y-6 text-left" id="admin-hall-recorder-key-tab">
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100">
          <div className="flex items-center gap-2.5">
            <KeyRound className="w-5 h-5 text-emerald-600" />
            <div>
              <h3 className="text-sm font-bold text-slate-900">
                Отдельный ключ телефона-рекордера (права только на запись в hall-inbox/, 152-ФЗ)
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Минимальные права: рекордер не может читать, удалять или получать список других записей и клиентских данных.
              </p>
            </div>
          </div>
          {status?.configured && (
            <button
              type="button"
              id="hall-key-revoke-btn"
              onClick={handleRevokeKey}
              className="px-3 py-1.5 rounded-lg border border-rose-200 text-rose-700 hover:bg-rose-50 text-xs font-semibold flex items-center gap-1.5 shrink-0"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Отозвать ключ</span>
            </button>
          )}
        </div>

        {error && (
          <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-700 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {successMsg && (
          <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 flex items-start gap-2">
            <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{successMsg}</span>
          </div>
        )}

        {/* Current key state */}
        {loading ? (
          <div className="text-xs text-slate-400 py-2">Загрузка конфигурации...</div>
        ) : status?.keyInfo ? (
          <dl className="grid grid-cols-1 sm:grid-cols-4 gap-4 p-3.5 rounded-lg bg-slate-50 border border-slate-200 text-xs">
            <div>
              <dt className="text-[11px] text-slate-400">Key ID</dt>
              <dd className="font-mono font-semibold text-slate-900 mt-0.5 break-all">{status.keyInfo.keyId}</dd>
            </div>
            <div>
              <dt className="text-[11px] text-slate-400">Область прав (152-ФЗ)</dt>
              <dd className="font-mono text-emerald-700 font-semibold mt-0.5">
                s3:PutObject → {status.keyInfo.prefix}*
              </dd>
            </div>
            <div>
              <dt className="text-[11px] text-slate-400">Привязка зала / устройства</dt>
              <dd className="text-slate-700 mt-0.5">
                {status.keyInfo.hallId || '—'} · {status.keyInfo.deviceId || '—'}
              </dd>
            </div>
            <div>
              <dt className="text-[11px] text-slate-400">Статистика загрузок</dt>
              <dd className="text-slate-700 tabular-nums mt-0.5">
                {status.keyInfo.uploadCount} файлов
                {status.keyInfo.lastUsedAt ? ` · ${new Date(status.keyInfo.lastUsedAt).toLocaleString('ru-RU')}` : ''}
              </dd>
            </div>
          </dl>
        ) : (
          <div className="p-3.5 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-600">
            Write-only ключ для телефона-рекордера ещё не выпущен. Выдайте новый ключ ниже.
          </div>
        )}

        {/* One-time secret reveal immediately after issuance */}
        {issuedSecretOnce && (
          <div className="p-4 rounded-xl bg-amber-50 border border-amber-300 space-y-3 text-xs" id="hall-key-issued-secret-box">
            <div className="flex items-center gap-2 font-bold text-amber-950">
              <Lock className="w-4 h-4 text-amber-700" />
              <span>Сохраните ключ сейчас — секретная часть больше не будет отображаться</span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div className="bg-white border border-amber-200 rounded-lg p-2.5 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[10px] font-semibold uppercase text-slate-400">Key ID (x-hall-upload-key)</div>
                  <div className="font-mono font-semibold text-slate-900 truncate">{issuedSecretOnce.plainKeyId}</div>
                </div>
                <button
                  type="button"
                  onClick={() => handleCopy('keyId', issuedSecretOnce.plainKeyId)}
                  className="p-1.5 rounded border border-slate-200 hover:bg-slate-50"
                >
                  {copiedField === 'keyId' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5 text-slate-600" />}
                </button>
              </div>

              <div className="bg-white border border-amber-200 rounded-lg p-2.5 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[10px] font-semibold uppercase text-slate-400">Secret Key (x-hall-upload-secret)</div>
                  <div className="font-mono font-semibold text-slate-900 truncate">{issuedSecretOnce.plainSecretKey}</div>
                </div>
                <button
                  type="button"
                  onClick={() => handleCopy('secretKey', issuedSecretOnce.plainSecretKey)}
                  className="p-1.5 rounded border border-slate-200 hover:bg-slate-50"
                >
                  {copiedField === 'secretKey' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5 text-slate-600" />}
                </button>
              </div>
            </div>

            <div className="text-[11px] text-amber-950">
              Ключ объекта в S3 формируется сервером строго по шаблону{' '}
              <span className="font-mono font-semibold">
                {`${issuedSecretOnce.prefix}\${device_id}/YYYYMMDD_HHMMSS_\${uuid}<ext>`}
              </span>{' '}
              с заголовком <span className="font-mono font-semibold">If-None-Match: *</span> (поддерживаются PUT и POST).
            </div>

            <div className="bg-slate-900 text-slate-100 rounded-lg p-3 font-mono text-[11px] overflow-x-auto">
              {`curl -X PUT "<URL_СЕРВЕРА>${issuedSecretOnce.endpointPath}" \\\n  -H "Authorization: Bearer ${issuedSecretOnce.plainKeyId}:${issuedSecretOnce.plainSecretKey}" \\\n  -F "hall_source=dictaphone" \\\n  -F "file=@REC_20261207_091530.wav"`}
            </div>
          </div>
        )}

        {/* Issue / Rotate Form */}
        <form onSubmit={handleIssueKey} className="grid grid-cols-1 sm:grid-cols-5 gap-3 pt-2 items-end">
          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">Зал (hall_id)</label>
            <input
              type="text"
              value={issueHallId}
              onChange={(e) => setIssueHallId(e.target.value)}
              className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">Устройство (device_id)</label>
            <input
              type="text"
              value={issueDeviceId}
              onChange={(e) => setIssueDeviceId(e.target.value)}
              className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">Тип записи</label>
            <select
              value={issueSource}
              onChange={(e) => setIssueSource(e.target.value as HallAudioSource)}
              className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white"
            >
              <option value="dictaphone">Диктофон</option>
              <option value="petlichka">Петличка</option>
            </select>
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">Префикс S3 inbox</label>
            <input
              type="text"
              value={issuePrefix}
              onChange={(e) => setIssuePrefix(e.target.value)}
              className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg"
            />
          </div>
          <button
            type="submit"
            id="hall-key-issue-btn"
            disabled={issuing}
            className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold flex items-center justify-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${issuing ? 'animate-spin' : ''}`} />
            <span>{status?.configured ? 'Перевыпустить ключ' : 'Выдать ключ'}</span>
          </button>
        </form>
      </div>

      {/* Timeweb S3 direct sub-key & IAM PutObject-only policy */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div>
          <h4 className="text-sm font-bold text-slate-900">
            Прямой ограниченный ключ S3 Timeweb (<span className="font-mono">s3:PutObject</span> только в <span className="font-mono">{s3InboxPrefix || 'hall-inbox/'}</span>)
          </h4>
          <p className="text-xs text-slate-500 mt-0.5">
            Если телефон-рекордер загружает файлы напрямую в Timeweb S3 минуя прокси-эндпоинт сервера, создайте отдельного пользователя S3 со следующей политикой минимальных прав.
          </p>
        </div>

        <form onSubmit={handleSaveS3SubKey} className="grid grid-cols-1 sm:grid-cols-4 gap-3 items-end">
          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">HALL_S3_UPLOAD_KEY_ID</label>
            <input
              type="text"
              value={s3KeyId}
              onChange={(e) => setS3KeyId(e.target.value)}
              placeholder="S3 write-only access key"
              className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">
              HALL_S3_UPLOAD_SECRET_KEY {status?.s3UploadConfig?.hasSecretKey ? '(задан)' : ''}
            </label>
            <input
              type="password"
              value={s3SecretKey}
              onChange={(e) => setS3SecretKey(e.target.value)}
              placeholder={status?.s3UploadConfig?.hasSecretKey ? 'Оставьте пустым чтобы не менять' : 'Новый секрет S3'}
              className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">HALL_INBOX_PREFIX</label>
            <input
              type="text"
              value={s3InboxPrefix}
              onChange={(e) => setS3InboxPrefix(e.target.value)}
              placeholder="hall-inbox/"
              className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg"
            />
          </div>
          <button
            type="submit"
            disabled={savingS3}
            className="px-4 py-2 rounded-lg border border-slate-300 hover:bg-slate-50 text-xs font-bold text-slate-800"
          >
            {savingS3 ? 'Сохранение...' : 'Сохранить S3-настройки'}
          </button>
        </form>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-slate-500">
              Готовая IAM-политика для бакета Timeweb (строго запись <span className="font-mono">s3:PutObject</span> в <span className="font-mono">{status?.s3UploadConfig?.inboxPrefix || 'hall-inbox/'}*</span>)
            </span>
            {status?.iamPolicyJson && (
              <button
                type="button"
                onClick={() => handleCopy('iam', status.iamPolicyJson)}
                className="text-[11px] font-semibold text-emerald-700 hover:underline flex items-center gap-1"
              >
                {copiedField === 'iam' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                <span>{copiedField === 'iam' ? 'Скопировано' : 'Копировать IAM JSON'}</span>
              </button>
            )}
          </div>
          <pre className="bg-slate-900 text-slate-100 rounded-lg p-3.5 text-[11px] font-mono overflow-x-auto">
            {status?.iamPolicyJson || '{}'}
          </pre>
        </div>

        <div className="pt-3 border-t border-slate-100 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-slate-500">
              Защита от перезаписи: шаблон <span className="font-mono text-slate-700">hall-inbox/{'${device_id}'}/YYYYMMDD_HHMMSS_{'${uuid}'}&lt;ext&gt;</span> и <span className="font-mono text-slate-700">If-None-Match: *</span> (412). Проверка читает статус версионирования по политике из «Настройки зального модуля» (не включает его принудительно).
            </span>
            <button
              type="button"
              id="hall-verify-s3-protection-btn"
              onClick={handleVerifyS3Protection}
              disabled={verifyingS3}
              className="px-3 py-1.5 rounded-lg border border-slate-300 hover:bg-slate-50 disabled:opacity-50 text-[11px] font-semibold text-slate-800 flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3 h-3 ${verifyingS3 ? 'animate-spin' : ''}`} />
              <span>{verifyingS3 ? 'Проверка Timeweb S3...' : 'Проверить If-None-Match и версионирование'}</span>
            </button>
          </div>
          {s3ProbeResult && (
            <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-[11px] text-slate-700 space-y-1">
              <div>
                <strong>Условная запись (If-None-Match: *):</strong>{' '}
                {s3ProbeResult.conditionalWriteSupported === true
                  ? `Подтверждена (HTTP ${s3ProbeResult.conditionalWriteStatusCode || 412})`
                  : s3ProbeResult.conditionalWriteSupported === false
                  ? `Не сработала (HTTP ${s3ProbeResult.conditionalWriteStatusCode ?? '—'}) — защищено UUID-шаблоном`
                  : 'S3 не настроен'}
                {' · '}
                <strong>Версионирование:</strong> {s3ProbeResult.versioningStatus}
              </div>
              <div className="text-slate-500">{s3ProbeResult.protectionSummary}</div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
