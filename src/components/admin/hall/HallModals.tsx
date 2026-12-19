/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useState } from 'react';
import { AlertTriangle, Check, Copy, KeyRound, X } from 'lucide-react';
import type { HallSourceKind } from '../../../types.js';
import {
  type AdminHallItem,
  type AdminHallSourceItem,
  type AdminHallUnsortedItem,
  type OneTimeHallTokenPayload,
  SOURCE_KIND_OPTIONS,
} from './types.js';

interface OneTimeTokenModalProps {
  payload: OneTimeHallTokenPayload | null;
  onClose: () => void;
}

/**
 * Одноразовый показ plain-токена зала.
 * Токен никуда не сохраняется (ни в localStorage, ни в sessionStorage) и очищается из памяти при закрытии.
 */
export function OneTimeTokenModal({ payload, onClose }: OneTimeTokenModalProps) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [payload?.plainToken]);

  if (!payload) return null;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(payload.plainToken);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback copy via temporary input without persisting token
      const input = document.createElement('textarea');
      input.value = payload.plainToken;
      input.style.position = 'fixed';
      input.style.opacity = '0';
      document.body.appendChild(input);
      input.select();
      try {
        document.execCommand('copy');
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      } finally {
        document.body.removeChild(input);
      }
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="one-time-token-title"
    >
      <div className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-6 shadow-xl text-left">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <KeyRound className="w-5 h-5 text-amber-600 shrink-0" />
            <h3 id="one-time-token-title" className="text-base font-semibold text-slate-900">
              {payload.mode === 'created'
                ? `Токен подключения для «${payload.hallName}»`
                : `Новый токен для «${payload.hallName}»`}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 transition-colors"
            aria-label="Закрыть окно"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-950 leading-relaxed">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">
                Сохраните токен сейчас — позже мы его не восстановим.
              </p>
              <p className="mt-1 text-amber-900">
                Сервер хранит только криптографический хэш. После закрытия этого окна токен
                больше нигде не отображается — при утере потребуется перегенерация.
              </p>
            </div>
          </div>
        </div>

        <div className="mt-4">
          <div className="flex items-center justify-between text-xs text-slate-500 mb-1.5">
            <span>
              Зал: <span className="font-mono text-slate-700">{payload.hallId}</span>
            </span>
            <span>Одноразовый показ</span>
          </div>
          <div className="flex items-stretch gap-2">
            <code
              className="flex-1 select-all overflow-x-auto rounded-lg border border-slate-300 bg-slate-50 px-3 py-2.5 font-mono text-xs text-slate-900 tabular-nums"
              data-testid="one-time-plain-token"
            >
              {payload.plainToken}
            </code>
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
            >
              {copied ? (
                <>
                  <Check className="w-4 h-4 text-emerald-400" /> Скопировано
                </>
              ) : (
                <>
                  <Copy className="w-4 h-4" /> Скопировать
                </>
              )}
            </button>
          </div>
        </div>

        <div className="mt-6 flex justify-end border-t border-slate-100 pt-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700 transition-colors whitespace-nowrap"
          >
            Я сохранил токен, закрыть
          </button>
        </div>
      </div>
    </div>
  );
}

interface ConfirmActionModalProps {
  open: boolean;
  title: string;
  description: string;
  warning?: string;
  confirmLabel: string;
  confirmTone?: 'danger' | 'warning';
  requireCheckboxLabel?: string;
  busy?: boolean;
  onConfirm: () => Promise<void> | void;
  onCancel: () => void;
}

export function ConfirmActionModal({
  open,
  title,
  description,
  warning,
  confirmLabel,
  confirmTone = 'danger',
  requireCheckboxLabel,
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmActionModalProps) {
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    setChecked(false);
  }, [open, title]);

  if (!open) return null;

  const canSubmit = !busy && (!requireCheckboxLabel || checked);
  const confirmClasses =
    confirmTone === 'warning'
      ? 'bg-amber-600 hover:bg-amber-700 text-white'
      : 'bg-red-600 hover:bg-red-700 text-white';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
      role="dialog"
      aria-modal="true"
    >
      <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-xl text-left">
        <div className="flex items-start justify-between gap-4">
          <h3 className="text-base font-semibold text-slate-900">{title}</h3>
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 transition-colors"
            aria-label="Закрыть"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="mt-3 text-sm text-slate-600 leading-relaxed">{description}</p>

        {warning && (
          <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
            {warning}
          </div>
        )}

        {requireCheckboxLabel && (
          <label className="mt-4 flex items-start gap-2.5 text-xs text-slate-700 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={checked}
              onChange={(e) => setChecked(e.target.checked)}
              className="mt-0.5 rounded border-slate-300 text-slate-900 focus:ring-slate-900"
            />
            <span>{requireCheckboxLabel}</span>
          </label>
        )}

        <div className="mt-6 flex items-center justify-end gap-2 border-t border-slate-100 pt-4">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap"
          >
            Отмена
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={!canSubmit}
            className={`rounded-lg px-4 py-2 text-xs font-semibold transition-colors whitespace-nowrap disabled:opacity-50 ${confirmClasses}`}
          >
            {busy ? 'Выполняется...' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

interface HallFormModalProps {
  open: boolean;
  editingHall: AdminHallItem | null;
  busy: boolean;
  onSubmit: (payload: {
    id: string;
    name: string;
    description: string;
    enabled: boolean;
    heartbeat_timeout_minutes: number;
    auto_register_sources: boolean;
  }) => Promise<void>;
  onClose: () => void;
}

export function HallFormModal({
  open,
  editingHall,
  busy,
  onSubmit,
  onClose,
}: HallFormModalProps) {
  const [hallId, setHallId] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [timeoutMinutes, setTimeoutMinutes] = useState('10');
  const [autoRegister, setAutoRegister] = useState(true);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setLocalError(null);
    if (editingHall) {
      setHallId(editingHall.id);
      setName(editingHall.name);
      setDescription(editingHall.description || '');
      setEnabled(editingHall.enabled);
      setTimeoutMinutes(String(editingHall.heartbeat_timeout_minutes));
      setAutoRegister(editingHall.auto_register_sources);
    } else {
      setHallId('');
      setName('');
      setDescription('');
      setEnabled(true);
      setTimeoutMinutes('10');
      setAutoRegister(true);
    }
  }, [open, editingHall]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    const trimmedName = name.trim();
    const trimmedId = hallId.trim().toLowerCase();
    const parsedTimeout = Number.parseInt(timeoutMinutes, 10);

    if (!editingHall && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(trimmedId)) {
      setLocalError('Идентификатор зала должен содержать латинские буквы в нижнем регистре, цифры, "-" или "_".');
      return;
    }
    if (!trimmedName) {
      setLocalError('Укажите название зала.');
      return;
    }
    if (!Number.isInteger(parsedTimeout) || parsedTimeout < 1 || parsedTimeout > 1440) {
      setLocalError('Порог тишины должен быть целым числом от 1 до 1440 минут.');
      return;
    }

    await onSubmit({
      id: trimmedId,
      name: trimmedName,
      description: description.trim(),
      enabled,
      heartbeat_timeout_minutes: parsedTimeout,
      auto_register_sources: autoRegister,
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
      role="dialog"
      aria-modal="true"
    >
      <div className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-6 shadow-xl text-left">
        <div className="flex items-start justify-between gap-4">
          <h3 className="text-base font-semibold text-slate-900">
            {editingHall ? `Редактировать зал «${editingHall.name}»` : 'Новый зал'}
          </h3>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            aria-label="Закрыть"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-4">
          {localError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
              {localError}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Идентификатор (slug)
              </label>
              <input
                type="text"
                value={hallId}
                onChange={(e) => setHallId(e.target.value)}
                disabled={Boolean(editingHall) || busy}
                placeholder="hall6"
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 disabled:bg-slate-100 disabled:text-slate-500 focus:border-slate-900 focus:outline-none"
                required
              />
              <p className="mt-1 text-[11px] text-slate-500">
                Используется в S3-пути `hall-inbox/&#123;hall_id&#125;/...`
              </p>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Название зала
              </label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={busy}
                placeholder="Зал 6 (Косметология)"
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                required
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Описание (необязательно)
            </label>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              disabled={busy}
              placeholder="Этаж, зона ресепшена или заметка"
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Порог тишины (минут)
              </label>
              <input
                type="number"
                min={1}
                max={1440}
                value={timeoutMinutes}
                onChange={(e) => setTimeoutMinutes(e.target.value)}
                disabled={busy}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs tabular-nums text-slate-900 focus:border-slate-900 focus:outline-none"
                required
              />
              <p className="mt-1 text-[11px] text-slate-500">
                После этого интервала без контакта источник переходит в статус «Молчит».
              </p>
            </div>

            <div className="space-y-3 pt-1">
              <label className="flex items-start gap-2.5 text-xs text-slate-800 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoRegister}
                  onChange={(e) => setAutoRegister(e.target.checked)}
                  disabled={busy}
                  className="mt-0.5 rounded border-slate-300 text-slate-900 focus:ring-slate-900"
                />
                <span>
                  <span className="font-medium block">Саморегистрация источников</span>
                  <span className="text-[11px] text-slate-500">
                    Если выключено — новые источники попадут в карантин `_unsorted/`.
                  </span>
                </span>
              </label>

              <label className="flex items-center gap-2.5 text-xs text-slate-800 cursor-pointer">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                  disabled={busy}
                  className="rounded border-slate-300 text-slate-900 focus:ring-slate-900"
                />
                <span className="font-medium">Зал активен (принимает записи)</span>
              </label>
            </div>
          </div>

          {!editingHall && (
            <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-600">
              После создания зала система сгенерирует токен подключения и покажет его один раз.
            </p>
          )}

          <div className="flex items-center justify-end gap-2 border-t border-slate-100 pt-4">
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
            >
              Отмена
            </button>
            <button
              type="submit"
              disabled={busy}
              className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap"
            >
              {busy ? 'Сохранение...' : editingHall ? 'Сохранить изменения' : 'Создать зал'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface SourceFormModalProps {
  open: boolean;
  halls: AdminHallItem[];
  editingSource: AdminHallSourceItem | null;
  defaultHallId?: string;
  busy: boolean;
  onSubmit: (payload: {
    id: string;
    hall_id: string;
    current_hall_id?: string;
    name: string;
    kind: HallSourceKind;
    enabled: boolean;
  }) => Promise<void>;
  onClose: () => void;
}

export function SourceFormModal({
  open,
  halls,
  editingSource,
  defaultHallId,
  busy,
  onSubmit,
  onClose,
}: SourceFormModalProps) {
  const [sourceId, setSourceId] = useState('');
  const [hallId, setHallId] = useState('');
  const [name, setName] = useState('');
  const [kind, setKind] = useState<HallSourceKind>('pc_ffmpeg');
  const [enabled, setEnabled] = useState(true);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setLocalError(null);
    if (editingSource) {
      setSourceId(editingSource.id);
      setHallId(editingSource.hall_id);
      setName(editingSource.name);
      setKind(editingSource.kind);
      setEnabled(editingSource.enabled);
    } else {
      setSourceId('');
      setHallId(defaultHallId || halls[0]?.id || '');
      setName('');
      setKind('pc_ffmpeg');
      setEnabled(true);
    }
  }, [open, editingSource, defaultHallId, halls]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    const trimmedId = sourceId.trim().toLowerCase();
    const trimmedName = name.trim();

    if (!editingSource && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(trimmedId)) {
      setLocalError('Идентификатор источника должен содержать латиницу, цифры, "-" или "_".');
      return;
    }
    if (!hallId) {
      setLocalError('Выберите зал.');
      return;
    }
    if (!trimmedName) {
      setLocalError('Укажите название источника.');
      return;
    }

    await onSubmit({
      id: trimmedId,
      hall_id: hallId,
      current_hall_id: editingSource?.hall_id,
      name: trimmedName,
      kind,
      enabled,
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
      role="dialog"
      aria-modal="true"
    >
      <div className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-6 shadow-xl text-left">
        <div className="flex items-start justify-between gap-4">
          <h3 className="text-base font-semibold text-slate-900">
            {editingSource ? `Редактировать источник «${editingSource.name}»` : 'Новый источник записи'}
          </h3>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            aria-label="Закрыть"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-4">
          {localError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
              {localError}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Идентификатор (source_id)
              </label>
              <input
                type="text"
                value={sourceId}
                onChange={(e) => setSourceId(e.target.value)}
                disabled={Boolean(editingSource) || busy}
                placeholder="android-reception-1"
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 disabled:bg-slate-100 disabled:text-slate-500 focus:border-slate-900 focus:outline-none"
                required
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Зал
              </label>
              <select
                value={hallId}
                onChange={(e) => setHallId(e.target.value)}
                disabled={busy}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                required
              >
                {halls.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.name} ({h.id}){!h.enabled ? ' — отключён' : ''}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Название источника
              </label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={busy}
                placeholder="Телефон стойки ресепшена"
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                required
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Тип устройства
              </label>
              <select
                value={kind}
                onChange={(e) => setKind(e.target.value as HallSourceKind)}
                disabled={busy}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
              >
                {SOURCE_KIND_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <label className="flex items-center gap-2.5 text-xs text-slate-800 cursor-pointer">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              disabled={busy}
              className="rounded border-slate-300 text-slate-900 focus:ring-slate-900"
            />
            <span className="font-medium">Источник активен (участвует в приёме и мониторинге)</span>
          </label>

          <div className="flex items-center justify-end gap-2 border-t border-slate-100 pt-4">
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
            >
              Отмена
            </button>
            <button
              type="submit"
              disabled={busy}
              className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap"
            >
              {busy ? 'Сохранение...' : editingSource ? 'Сохранить' : 'Добавить источник'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface AssignUnsortedModalProps {
  item: AdminHallUnsortedItem | null;
  halls: AdminHallItem[];
  busy: boolean;
  onSubmit: (payload: {
    unsortedId: string;
    hall_id: string;
    source_id: string;
    auto_create_source: boolean;
    trigger_poll: boolean;
  }) => Promise<void>;
  onClose: () => void;
}

export function AssignUnsortedModal({
  item,
  halls,
  busy,
  onSubmit,
  onClose,
}: AssignUnsortedModalProps) {
  const activeHalls = halls.filter((h) => h.enabled);
  const [hallId, setHallId] = useState('');
  const [sourceId, setSourceId] = useState('');
  const [customSourceMode, setCustomSourceMode] = useState(false);
  const [autoCreateSource, setAutoCreateSource] = useState(true);
  const [triggerPoll, setTriggerPoll] = useState(true);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (!item) return;
    setLocalError(null);
    const detectedHall = activeHalls.find((h) => h.id === item.detected_hall_id);
    const initialHall = detectedHall || activeHalls[0] || halls[0];
    const nextHallId = initialHall?.id || '';
    setHallId(nextHallId);

    const hallSources = initialHall?.sources.filter((s) => s.enabled) || [];
    const matchedSource = hallSources.find((s) => s.id === item.detected_source_id);
    if (matchedSource) {
      setCustomSourceMode(false);
      setSourceId(matchedSource.id);
    } else if (item.detected_source_id) {
      setCustomSourceMode(true);
      setSourceId(item.detected_source_id);
    } else if (hallSources.length > 0) {
      setCustomSourceMode(false);
      setSourceId(hallSources[0].id);
    } else {
      setCustomSourceMode(true);
      setSourceId('');
    }
    setAutoCreateSource(true);
    setTriggerPoll(true);
  }, [item, halls]);

  if (!item) return null;

  const selectedHall = halls.find((h) => h.id === hallId);
  const availableSources = (selectedHall?.sources || []).filter((s) => s.enabled);

  const handleHallChange = (nextHallId: string) => {
    setHallId(nextHallId);
    const targetHall = halls.find((h) => h.id === nextHallId);
    const srcs = (targetHall?.sources || []).filter((s) => s.enabled);
    if (!customSourceMode) {
      setSourceId(srcs[0]?.id || '');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    const cleanSource = sourceId.trim().toLowerCase();
    if (!hallId) {
      setLocalError('Выберите целевой зал.');
      return;
    }
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(cleanSource)) {
      setLocalError('Укажите корректный source_id (латиница, цифры, "-" или "_").');
      return;
    }

    await onSubmit({
      unsortedId: item.id,
      hall_id: hallId,
      source_id: cleanSource,
      auto_create_source: autoCreateSource,
      trigger_poll: triggerPoll,
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
      role="dialog"
      aria-modal="true"
    >
      <div className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-6 shadow-xl text-left">
        <div className="flex items-start justify-between gap-4">
          <h3 className="text-base font-semibold text-slate-900">
            Привязать сегмент к залу и источнику
          </h3>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            aria-label="Закрыть"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700 space-y-1">
          <div className="font-mono break-all text-slate-900">{item.s3_key}</div>
          {item.reason_details && <div className="text-slate-500">{item.reason_details}</div>}
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-4">
          {localError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
              {localError}
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Целевой зал
            </label>
            <select
              value={hallId}
              onChange={(e) => handleHallChange(e.target.value)}
              disabled={busy}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
              required
            >
              {activeHalls.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name} ({h.id})
                </option>
              ))}
            </select>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-xs font-medium text-slate-700">Источник записи</label>
              {availableSources.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    const nextCustom = !customSourceMode;
                    setCustomSourceMode(nextCustom);
                    if (!nextCustom) {
                      setSourceId(availableSources[0]?.id || '');
                    } else {
                      setSourceId(item.detected_source_id || '');
                    }
                  }}
                  className="text-[11px] font-medium text-slate-600 underline hover:text-slate-900"
                >
                  {customSourceMode ? 'Выбрать существующий' : 'Указать новый source_id'}
                </button>
              )}
            </div>

            {!customSourceMode && availableSources.length > 0 ? (
              <select
                value={sourceId}
                onChange={(e) => setSourceId(e.target.value)}
                disabled={busy}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                required
              >
                {availableSources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.id})
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                value={sourceId}
                onChange={(e) => setSourceId(e.target.value)}
                disabled={busy}
                placeholder="android-hall1"
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                required
              />
            )}
          </div>

          <div className="space-y-2">
            {customSourceMode && (
              <label className="flex items-center gap-2.5 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoCreateSource}
                  onChange={(e) => setAutoCreateSource(e.target.checked)}
                  disabled={busy}
                  className="rounded border-slate-300 text-slate-900 focus:ring-slate-900"
                />
                <span>Автоматически зарегистрировать новый источник в выбранном зале</span>
              </label>
            )}

            <label className="flex items-center gap-2.5 text-xs text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={triggerPoll}
                onChange={(e) => setTriggerPoll(e.target.checked)}
                disabled={busy}
                className="rounded border-slate-300 text-slate-900 focus:ring-slate-900"
              />
              <span>Сразу запустить поллер для нормализации и обработки сегмента</span>
            </label>
          </div>

          <div className="flex items-center justify-end gap-2 border-t border-slate-100 pt-4">
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
            >
              Отмена
            </button>
            <button
              type="submit"
              disabled={busy || activeHalls.length === 0}
              className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50 whitespace-nowrap"
            >
              {busy ? 'Перенос...' : 'Привязать и обработать'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
