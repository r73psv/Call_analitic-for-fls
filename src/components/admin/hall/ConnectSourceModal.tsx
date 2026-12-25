/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  KeyRound,
  Radio,
  ShieldAlert,
  Smartphone,
  Terminal,
  X,
} from 'lucide-react';
import type { HallSourceKind } from '../../../types.js';
import {
  generateHallClientBundle,
  resolveClientPlatform,
  type HallClientTemplatePlatform,
} from '../../../services/hallClientTemplates.js';
import type { AdminHallItem, AdminHallSourceItem } from './types.js';

interface ConnectSourceModalProps {
  open: boolean;
  halls: AdminHallItem[];
  sources: AdminHallSourceItem[];
  initialHallId?: string;
  initialSourceId?: string;
  maxSegmentMb?: number;
  onRequestRotateToken: (hall: AdminHallItem) => void;
  onClose: () => void;
}

const PLATFORM_OPTIONS: Array<{
  id: HallClientTemplatePlatform;
  label: string;
  hint: string;
}> = [
  { id: 'pc_ffmpeg', label: 'ПК (ffmpeg / донглы)', hint: 'Windows + USB-микрофон' },
  { id: 'radio_rx', label: 'Радио-RX (вход ПК)', hint: 'Приёмник как вход ПК-скрипта' },
  { id: 'android', label: 'Android', hint: 'Смартфон / планшет' },
  { id: 'ios', label: 'iOS', hint: 'iPhone / iPad' },
];

function downloadTextFile(filename: string, content: string, mimeType = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export function ConnectSourceModal({
  open,
  halls,
  sources,
  initialHallId,
  initialSourceId,
  maxSegmentMb = 50,
  onRequestRotateToken,
  onClose,
}: ConnectSourceModalProps) {
  const [selectedHallId, setSelectedHallId] = useState<string>('');
  const [selectedSourceMode, setSelectedSourceMode] = useState<'existing' | 'custom'>('existing');
  const [selectedSourceId, setSelectedSourceId] = useState<string>('');
  const [customSourceId, setCustomSourceId] = useState<string>('pc_recorder_01');
  const [customSourceName, setCustomSourceName] = useState<string>('');
  const [platform, setPlatform] = useState<HallClientTemplatePlatform>('pc_ffmpeg');
  const [serverUrl, setServerUrl] = useState<string>(() =>
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://your-server.example.com'
  );
  const [audioDevice, setAudioDevice] = useState<string>('');
  const [showFullScript, setShowFullScript] = useState<boolean>(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Инициализация при открытии окна
  useEffect(() => {
    if (!open) return;
    const defaultHall = initialHallId || halls[0]?.id || '';
    setSelectedHallId(defaultHall);

    const hallSources = sources.filter((s) => s.hall_id === defaultHall);
    if (initialSourceId) {
      const found = hallSources.find((s) => s.id === initialSourceId);
      if (found) {
        setSelectedSourceMode('existing');
        setSelectedSourceId(found.id);
        setPlatform(resolveClientPlatform(found.kind));
      } else {
        setSelectedSourceMode('custom');
        setCustomSourceId(initialSourceId);
      }
    } else if (hallSources.length > 0) {
      setSelectedSourceMode('existing');
      setSelectedSourceId(hallSources[0].id);
      setPlatform(resolveClientPlatform(hallSources[0].kind));
    } else {
      setSelectedSourceMode('custom');
      setSelectedSourceId('');
      setCustomSourceId('pc_recorder_01');
      setPlatform('pc_ffmpeg');
    }
    setAudioDevice('');
    setShowFullScript(false);
    setCopiedKey(null);
  }, [open, initialHallId, initialSourceId, halls, sources]);

  const selectedHall = useMemo(
    () => halls.find((h) => h.id === selectedHallId) || null,
    [halls, selectedHallId]
  );

  const sourcesInSelectedHall = useMemo(
    () => sources.filter((s) => s.hall_id === selectedHallId),
    [sources, selectedHallId]
  );

  const selectedExistingSource = useMemo(
    () =>
      selectedSourceMode === 'existing'
        ? sourcesInSelectedHall.find((s) => s.id === selectedSourceId) || null
        : null,
    [selectedSourceMode, sourcesInSelectedHall, selectedSourceId]
  );

  const effectiveSourceId = useMemo(() => {
    if (selectedSourceMode === 'existing' && selectedExistingSource) {
      return selectedExistingSource.id;
    }
    const clean = customSourceId
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '');
    return clean || 'source_01';
  }, [selectedSourceMode, selectedExistingSource, customSourceId]);

  const effectiveSourceName = useMemo(() => {
    if (selectedSourceMode === 'existing' && selectedExistingSource) {
      return selectedExistingSource.name;
    }
    return customSourceName.trim() || effectiveSourceId;
  }, [selectedSourceMode, selectedExistingSource, customSourceName, effectiveSourceId]);

  const bundle = useMemo(() => {
    const hallId = selectedHall?.id || 'hall1';
    return generateHallClientBundle({
      serverUrl,
      hallId,
      hallName: selectedHall?.name,
      sourceId: effectiveSourceId,
      sourceName: effectiveSourceName,
      sourceKind: platform as HallSourceKind,
      tokenHint: selectedHall?.ingest_token_hint,
      audioDevice: audioDevice.trim() || undefined,
      heartbeatTimeoutMinutes: selectedHall?.heartbeat_timeout_minutes ?? 10,
      maxSegmentMb,
    });
  }, [
    serverUrl,
    selectedHall,
    effectiveSourceId,
    effectiveSourceName,
    platform,
    audioDevice,
    maxSegmentMb,
  ]);

  if (!open) return null;

  const handleHallChange = (nextHallId: string) => {
    setSelectedHallId(nextHallId);
    const nextSources = sources.filter((s) => s.hall_id === nextHallId);
    if (nextSources.length > 0) {
      setSelectedSourceMode('existing');
      setSelectedSourceId(nextSources[0].id);
      setPlatform(resolveClientPlatform(nextSources[0].kind));
    } else {
      setSelectedSourceMode('custom');
      setSelectedSourceId('');
    }
  };

  const handleSourceSelectChange = (value: string) => {
    if (value === '__custom__') {
      setSelectedSourceMode('custom');
      setSelectedSourceId('');
      return;
    }
    setSelectedSourceMode('existing');
    setSelectedSourceId(value);
    const found = sourcesInSelectedHall.find((s) => s.id === value);
    if (found) {
      setPlatform(resolveClientPlatform(found.kind));
    }
  };

  const handleCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 2200);
    } catch {
      // ignore clipboard errors in restricted environments
    }
  };

  const isPcPlatform = platform === 'pc_ffmpeg' || platform === 'radio_rx';

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="connect-source-modal-title"
    >
      <div className="w-full max-w-4xl max-h-[90vh] flex flex-col rounded-xl border border-slate-200 bg-white shadow-xl overflow-hidden">
        {/* Заголовок */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-200 px-6 py-4 shrink-0">
          <div>
            <h3
              id="connect-source-modal-title"
              className="text-base font-semibold text-slate-900"
            >
              Как подключить тонкий клиент к залу
            </h3>
            <p className="mt-0.5 text-xs text-slate-500">
              Все устройства отправляют сегменты строго через{' '}
              <span className="font-mono text-slate-700">POST /api/hall/ingest</span> — без
              прямых S3-ключей и секретов бакета.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-700 transition-colors"
            aria-label="Закрыть окно подключения"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Тело модального окна */}
        <div className="overflow-y-auto px-6 py-5 space-y-5 text-xs">
          {/* 1. Выбор зала, источника и типа клиента */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label
                htmlFor="connect-hall-select"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                Зал
              </label>
              <select
                id="connect-hall-select"
                value={selectedHallId}
                onChange={(e) => handleHallChange(e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
              >
                {halls.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.name} ({h.id}){!h.enabled ? ' — отключён' : ''}
                  </option>
                ))}
              </select>
              {selectedHall && (
                <p className="mt-1 text-[11px] text-slate-500">
                  Саморегистрация:{' '}
                  <span className="font-medium text-slate-700">
                    {selectedHall.auto_register_sources
                      ? 'включена (новый source_id создастся автоматически)'
                      : 'выключена (source_id нужно заранее добавить в реестр)'}
                  </span>
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="connect-source-select"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                Источник (<span className="font-mono">source_id</span>)
              </label>
              <select
                id="connect-source-select"
                value={selectedSourceMode === 'existing' ? selectedSourceId : '__custom__'}
                onChange={(e) => handleSourceSelectChange(e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
              >
                {sourcesInSelectedHall.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.id})
                  </option>
                ))}
                <option value="__custom__">+ Указать новый source_id вручную</option>
              </select>

              {selectedSourceMode === 'custom' && (
                <div className="mt-2 grid grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={customSourceId}
                    onChange={(e) => setCustomSourceId(e.target.value)}
                    placeholder="например: radio_rx_01"
                    className="rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                    aria-label="Новый source_id"
                  />
                  <input
                    type="text"
                    value={customSourceName}
                    onChange={(e) => setCustomSourceName(e.target.value)}
                    placeholder="Название устройства"
                    className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                    aria-label="Название нового источника"
                  />
                </div>
              )}
            </div>
          </div>

          {/* Выбор платформы клиента */}
          <div>
            <div className="text-xs font-medium text-slate-700 mb-1.5">Тип тонкого клиента</div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {PLATFORM_OPTIONS.map((opt) => {
                const active = platform === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setPlatform(opt.id)}
                    className={`rounded-lg border px-3 py-2 text-left transition-colors ${
                      active
                        ? 'border-slate-900 bg-slate-900 text-white'
                        : 'border-slate-200 bg-white text-slate-800 hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center gap-1.5 font-medium text-xs">
                      {opt.id === 'radio_rx' ? (
                        <Radio className="w-3.5 h-3.5 shrink-0" />
                      ) : opt.id === 'pc_ffmpeg' ? (
                        <Terminal className="w-3.5 h-3.5 shrink-0" />
                      ) : (
                        <Smartphone className="w-3.5 h-3.5 shrink-0" />
                      )}
                      <span className="truncate">{opt.label}</span>
                    </div>
                    <div
                      className={`mt-0.5 text-[11px] ${
                        active ? 'text-slate-300' : 'text-slate-500'
                      }`}
                    >
                      {opt.hint}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Адрес сервера + опциональное устройство DirectShow */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label
                htmlFor="connect-server-url"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                Адрес сервера (базовый URL)
              </label>
              <input
                id="connect-server-url"
                type="text"
                value={serverUrl}
                onChange={(e) => setServerUrl(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
              />
            </div>

            {isPcPlatform && (
              <div>
                <label
                  htmlFor="connect-audio-device"
                  className="block text-xs font-medium text-slate-700 mb-1"
                >
                  Аудиоустройство Windows (DirectShow, опционально)
                </label>
                <input
                  id="connect-audio-device"
                  type="text"
                  value={audioDevice}
                  onChange={(e) => setAudioDevice(e.target.value)}
                  placeholder={
                    platform === 'radio_rx'
                      ? 'Микрофон (USB Radio RX Dongle)'
                      : `Микрофон (USB Audio Dongle - ${selectedHall?.id || 'hall1'})`
                  }
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                />
              </div>
            )}
          </div>

          {/* 2. Блок безопасности токена (не раскрывает старый plain-токен; позволяет перевыпустить через одноразовое окно) */}
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-4">
            <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
              <div className="flex items-start gap-2.5 text-amber-950">
                <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <div className="font-semibold">
                    Токен зала:{' '}
                    <span className="font-mono">{bundle.tokenHint}</span>
                  </div>
                  <p className="text-[11px] leading-relaxed text-amber-900">
                    Открытый токен не хранится в базе и не вшивается в скрипт или JSON-конфиг.
                    Вместо <span className="font-mono font-semibold">{bundle.tokenPlaceholder}</span>{' '}
                    передайте ранее сохранённый токен зала через переменную окружения{' '}
                    <span className="font-mono font-semibold">{bundle.tokenEnvVar}</span> или
                    аргумент запуска. Если токен утерян — перевыпустите его (новый покажется один раз).
                  </p>
                </div>
              </div>

              {selectedHall && (
                <button
                  type="button"
                  onClick={() => onRequestRotateToken(selectedHall)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-white px-3 py-2 text-[11px] font-semibold text-amber-950 hover:bg-amber-100 transition-colors whitespace-nowrap shrink-0"
                >
                  <KeyRound className="w-3.5 h-3.5" />
                  Перегенерировать токен
                </button>
              )}
            </div>
          </div>

          {/* 3. Требования и рекомендации для выбранной платформы */}
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4">
            <div className="text-xs font-semibold text-slate-900 mb-2.5">
              Требования и порядок работы ({PLATFORM_OPTIONS.find((p) => p.id === platform)?.label})
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {bundle.requirements.map((req, idx) => (
                <div
                  key={idx}
                  className="rounded-lg border border-slate-200 bg-white p-3 space-y-1"
                >
                  <div className="font-semibold text-slate-900 text-xs">{req.title}</div>
                  <p className="text-[11px] text-slate-600 leading-relaxed">{req.details}</p>
                </div>
              ))}
            </div>
          </div>

          {/* 4. Автодеплой с Планировщиком Windows и команда ручного запуска (для ПК / Радио-RX) */}
          {isPcPlatform && (
            <div className="space-y-4">
              {bundle.deployCommand && (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-semibold text-slate-900">
                      1. Деплой автозапуска (Планировщик Windows: при загрузке и входе)
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleCopy('deploy', bundle.deployCommand!)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                      >
                        {copiedKey === 'deploy' ? (
                          <>
                            <Check className="w-3.5 h-3.5 text-emerald-600" />
                            Скопировано
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" />
                            Копировать команду
                          </>
                        )}
                      </button>
                      {bundle.installerScriptContent && bundle.installerScriptFilename && (
                        <button
                          type="button"
                          onClick={() =>
                            downloadTextFile(
                              bundle.installerScriptFilename!,
                              bundle.installerScriptContent!,
                              'text/plain;charset=utf-8'
                            )
                          }
                          className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-slate-800 whitespace-nowrap"
                        >
                          <Download className="w-3.5 h-3.5" />
                          Скачать {bundle.installerScriptFilename}
                        </button>
                      )}
                    </div>
                  </div>
                  <pre className="rounded-lg border border-slate-200 bg-slate-950 p-3.5 font-mono text-[11px] text-slate-100 overflow-x-auto leading-relaxed">
                    {bundle.deployCommand}
                  </pre>
                </div>
              )}

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="font-semibold text-slate-900">
                    2. Ручной тестовый запуск в PowerShell (токен через окружение)
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopy('launch', bundle.launchCommand)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                  >
                    {copiedKey === 'launch' ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-600" />
                        Скопировано
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        Копировать
                      </>
                    )}
                  </button>
                </div>
                <pre className="rounded-lg border border-slate-200 bg-slate-950 p-3.5 font-mono text-[11px] text-slate-100 overflow-x-auto leading-relaxed">
                  {bundle.launchCommand}
                </pre>
              </div>
            </div>
          )}

          {/* 5. Сгенерированный JSON-конфиг / мобильный профиль */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold text-slate-900">
                {isPcPlatform
                  ? `3. Конфигурация источника с VAD и синхронизацией часов (${bundle.configFilename})`
                  : `1. Профиль подключения клиента (${bundle.configFilename})`}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleCopy('config', bundle.configJson)}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                >
                  {copiedKey === 'config' ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-600" />
                      Скопировано
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      Копировать JSON
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    downloadTextFile(
                      bundle.configFilename,
                      bundle.configJson,
                      'application/json;charset=utf-8'
                    )
                  }
                  className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-slate-800 whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" />
                  Скачать .json
                </button>
              </div>
            </div>
            <pre className="max-h-60 rounded-lg border border-slate-200 bg-slate-50 p-3.5 font-mono text-[11px] text-slate-800 overflow-auto leading-relaxed">
              {bundle.configJson}
            </pre>
          </div>

          {/* 6. PowerShell-скрипт (для ПК и Радио-RX) */}
          {isPcPlatform && bundle.scriptContent && bundle.scriptFilename && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-semibold text-slate-900">
                  4. PowerShell-скрипт тонкого клиента ({bundle.scriptFilename})
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setShowFullScript((prev) => !prev)}
                    className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                  >
                    {showFullScript ? 'Скрыть код' : 'Показать код'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleCopy('script', bundle.scriptContent!)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                  >
                    {copiedKey === 'script' ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-600" />
                        Скопировано
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        Копировать .ps1
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      downloadTextFile(
                        bundle.scriptFilename!,
                        bundle.scriptContent!,
                        'text/plain;charset=utf-8'
                      )
                    }
                    className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-slate-800 whitespace-nowrap"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Скачать .ps1
                  </button>
                </div>
              </div>
              {showFullScript && (
                <pre className="max-h-72 rounded-lg border border-slate-200 bg-slate-950 p-3.5 font-mono text-[11px] text-slate-100 overflow-auto leading-relaxed">
                  {bundle.scriptContent}
                </pre>
              )}
            </div>
          )}

          {/* 7. Примеры HTTP-запросов (upload + heartbeat_only) */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-slate-900">
                  Пример отправки сегмента (multipart)
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopy('uploadCurl', bundle.uploadCurl)}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600 hover:text-slate-900 whitespace-nowrap"
                >
                  {copiedKey === 'uploadCurl' ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-600" />
                      Скопировано
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      Копировать
                    </>
                  )}
                </button>
              </div>
              <pre className="rounded-lg border border-slate-200 bg-slate-950 p-3 font-mono text-[11px] text-slate-100 overflow-x-auto leading-relaxed">
                {bundle.uploadCurl}
              </pre>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-slate-900">
                  Пример heartbeat в паузе (без аудио)
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopy('heartbeatCurl', bundle.heartbeatCurl)}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600 hover:text-slate-900 whitespace-nowrap"
                >
                  {copiedKey === 'heartbeatCurl' ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-600" />
                      Скопировано
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      Копировать
                    </>
                  )}
                </button>
              </div>
              <pre className="rounded-lg border border-slate-200 bg-slate-950 p-3 font-mono text-[11px] text-slate-100 overflow-x-auto leading-relaxed">
                {bundle.heartbeatCurl}
              </pre>
            </div>
          </div>
        </div>

        {/* Нижняя панель */}
        <div className="flex items-center justify-between gap-3 border-t border-slate-200 bg-slate-50 px-6 py-3 shrink-0">
          <div className="text-[11px] text-slate-500">
            Endpoint: <span className="font-mono text-slate-700">{bundle.ingestUrl}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 transition-colors whitespace-nowrap"
          >
            Готово
          </button>
        </div>
      </div>
    </div>
  );
}
