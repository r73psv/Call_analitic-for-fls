/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FolderInput,
  KeyRound,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import type {
  HallDailyStatsRecord,
  HallS3VersioningMode,
  HallSourceKind,
  HallUnsortedStatus,
} from '../../types.js';
import {
  getHallSourceMonitorStatus,
  getHallSourceNormalizedMetrics,
  summarizeHallMonitoring,
  type HallSourceMonitorStatus,
} from '../../services/hallMonitoring.js';
import {
  type AdminHallContractSettings,
  type AdminHallItem,
  type AdminHallSettingsResponse,
  type AdminHallSourceItem,
  type AdminHallSourcesResponse,
  type AdminHallUnsortedItem,
  type AdminHallUnsortedResponse,
  type AdminHallsResponse,
  type HallAdminSubTab,
  type OneTimeHallTokenPayload,
  SOURCE_KIND_LABELS,
  SOURCE_KIND_OPTIONS,
  UNSORTED_STATUS_LABELS,
  buildAdminHeaders,
  formatBytesRu,
  formatDateTimeRu,
  formatMonitorStatusText,
  getUnsortedReasonLabel,
  isAssignableAudioKey,
} from './hall/types.js';
import {
  AssignUnsortedModal,
  ConfirmActionModal,
  HallFormModal,
  OneTimeTokenModal,
  SourceFormModal,
} from './hall/HallModals.js';
import { ConnectSourceModal } from './hall/ConnectSourceModal.js';

interface HallManagementTabProps {
  authToken?: string | null;
  onConfigUpdated?: () => void;
}

export function HallManagementTab({ authToken, onConfigUpdated }: HallManagementTabProps) {
  const [subTab, setSubTab] = useState<HallAdminSubTab>('halls');

  const [halls, setHalls] = useState<AdminHallItem[]>([]);
  const [sources, setSources] = useState<AdminHallSourceItem[]>([]);
  const [unsortedItems, setUnsortedItems] = useState<AdminHallUnsortedItem[]>([]);
  const [unsortedCounts, setUnsortedCounts] = useState<Record<HallUnsortedStatus, number>>({
    pending: 0,
    reassigned: 0,
    ignored: 0,
    deleted: 0,
  });
  const [availableReasons, setAvailableReasons] = useState<string[]>([]);
  const [availableUnsortedHalls, setAvailableUnsortedHalls] = useState<string[]>([]);
  const [contractSettings, setContractSettings] = useState<AdminHallContractSettings | null>(null);
  const [recentSegmentsCount, setRecentSegmentsCount] = useState<number>(0);
  const [dailyStats, setDailyStats] = useState<HallDailyStatsRecord[]>([]);

  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [busyAction, setBusyAction] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState<number>(() => Date.now());

  // Фильтры «Источники»
  const [sourceHallFilter, setSourceHallFilter] = useState<string>('all');
  const [sourceStatusFilter, setSourceStatusFilter] = useState<'all' | HallSourceMonitorStatus>('all');
  const [sourceKindFilter, setSourceKindFilter] = useState<'all' | HallSourceKind>('all');
  const [sourceSearch, setSourceSearch] = useState<string>('');

  // Фильтры «Неразобранное»
  const [unsortedStatusFilter, setUnsortedStatusFilter] = useState<'all' | HallUnsortedStatus>('pending');
  const [unsortedReasonFilter, setUnsortedReasonFilter] = useState<string>('');
  const [unsortedDateFilter, setUnsortedDateFilter] = useState<string>('');
  const [unsortedHallFilter, setUnsortedHallFilter] = useState<string>('');
  const [unsortedSourceFilter, setUnsortedSourceFilter] = useState<string>('');

  // Форма «Настройки зального модуля»
  const [strictDraft, setStrictDraft] = useState<boolean>(false);
  const [graceSecDraft, setGraceSecDraft] = useState<string>('120');
  const [maxMbDraft, setMaxMbDraft] = useState<string>('50');
  const [vadEnabledDraft, setVadEnabledDraft] = useState<boolean>(true);
  const [vadMinRmsDraft, setVadMinRmsDraft] = useState<string>('0.008');
  const [vadAdaptiveMarginDbDraft, setVadAdaptiveMarginDbDraft] = useState<string>('6');
  const [vadSilenceStopSecDraft, setVadSilenceStopSecDraft] = useState<string>('8');
  const [vadPreRollMsDraft, setVadPreRollMsDraft] = useState<string>('1500');
  const [vadMaxSegmentSecDraft, setVadMaxSegmentSecDraft] = useState<string>('60');
  const [vadMinSegmentSecDraft, setVadMinSegmentSecDraft] = useState<string>('6');
  const [dialogueWindowEnabledDraft, setDialogueWindowEnabledDraft] = useState<boolean>(true);
  const [dialogueWindowMaxMinDraft, setDialogueWindowMaxMinDraft] = useState<string>('10');
  const [dialogueWindowMaxCharsDraft, setDialogueWindowMaxCharsDraft] = useState<string>('12000');
  const [dialogueGapSplitSecDraft, setDialogueGapSplitSecDraft] = useState<string>('120');
  const [dialogueMinWindowSecDraft, setDialogueMinWindowSecDraft] = useState<string>('10');
  const [s3VersioningModeDraft, setS3VersioningModeDraft] = useState<HallS3VersioningMode>('preserve');
  const [s3VersionCleanupEnabledDraft, setS3VersionCleanupEnabledDraft] = useState<boolean>(true);
  const [s3VersionRetentionHoursDraft, setS3VersionRetentionHoursDraft] = useState<string>('24');
  const [s3VersionCleanupIntervalHoursDraft, setS3VersionCleanupIntervalHoursDraft] = useState<string>('6');
  const [runningS3VersionCleanup, setRunningS3VersionCleanup] = useState<boolean>(false);
  const [savingSettings, setSavingSettings] = useState<boolean>(false);

  // Модальные окна
  const [oneTimeToken, setOneTimeToken] = useState<OneTimeHallTokenPayload | null>(null);
  const [hallFormOpen, setHallFormOpen] = useState<boolean>(false);
  const [editingHall, setEditingHall] = useState<AdminHallItem | null>(null);
  const [sourceFormOpen, setSourceFormOpen] = useState<boolean>(false);
  const [editingSource, setEditingSource] = useState<AdminHallSourceItem | null>(null);
  const [defaultSourceHallId, setDefaultSourceHallId] = useState<string | undefined>(undefined);
  const [assigningItem, setAssigningItem] = useState<AdminHallUnsortedItem | null>(null);
  const [connectModalOpen, setConnectModalOpen] = useState<boolean>(false);
  const [connectInitialHallId, setConnectInitialHallId] = useState<string | undefined>(undefined);
  const [connectInitialSourceId, setConnectInitialSourceId] = useState<string | undefined>(undefined);

  const [rotateTarget, setRotateTarget] = useState<AdminHallItem | null>(null);
  const [deleteHallTarget, setDeleteHallTarget] = useState<AdminHallItem | null>(null);
  const [deleteSourceTarget, setDeleteSourceTarget] = useState<AdminHallSourceItem | null>(null);
  const [deleteUnsortedTarget, setDeleteUnsortedTarget] = useState<AdminHallUnsortedItem | null>(null);

  // Периодическое обновление локального времени для точного отображения «молчит N мин»
  useEffect(() => {
    const timer = window.setInterval(() => setNowTick(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const buildUnsortedQuery = useCallback(() => {
    const params = new URLSearchParams();
    params.set('status', unsortedStatusFilter);
    if (unsortedReasonFilter) params.set('reason', unsortedReasonFilter);
    if (unsortedDateFilter) params.set('date', unsortedDateFilter);
    if (unsortedHallFilter) params.set('hall_id', unsortedHallFilter);
    if (unsortedSourceFilter.trim()) params.set('source_id', unsortedSourceFilter.trim());
    return params.toString();
  }, [
    unsortedStatusFilter,
    unsortedReasonFilter,
    unsortedDateFilter,
    unsortedHallFilter,
    unsortedSourceFilter,
  ]);

  const loadUnsortedOnly = useCallback(async () => {
    const headers = buildAdminHeaders(authToken);
    const res = await fetch(`/api/admin/hall-unsorted?${buildUnsortedQuery()}`, { headers });
    const data = (await res.json().catch(() => ({}))) as Partial<AdminHallUnsortedResponse> & {
      error?: string;
    };
    if (!res.ok) {
      throw new Error(data.error || `Ошибка загрузки _unsorted (${res.status})`);
    }
    setUnsortedItems(Array.isArray(data.items) ? data.items : []);
    if (data.countsByStatus) setUnsortedCounts(data.countsByStatus);
    setAvailableReasons(Array.isArray(data.availableReasons) ? data.availableReasons : []);
    setAvailableUnsortedHalls(Array.isArray(data.availableHalls) ? data.availableHalls : []);
  }, [authToken, buildUnsortedQuery]);

  const loadAllData = useCallback(
    async (opts: { silent?: boolean } = {}) => {
      if (opts.silent) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);

      try {
        const headers = buildAdminHeaders(authToken);
        const [hallsRes, sourcesRes, unsortedRes, settingsRes] = await Promise.all([
          fetch('/api/admin/halls', { headers }),
          fetch('/api/admin/hall-sources', { headers }),
          fetch(`/api/admin/hall-unsorted?${buildUnsortedQuery()}`, { headers }),
          fetch('/api/admin/hall-settings', { headers }),
        ]);

        const [hallsJson, sourcesJson, unsortedJson, settingsJson] = await Promise.all([
          hallsRes.json().catch(() => ({})),
          sourcesRes.json().catch(() => ({})),
          unsortedRes.json().catch(() => ({})),
          settingsRes.json().catch(() => ({})),
        ]);

        if (!hallsRes.ok) throw new Error(hallsJson?.error || `Ошибка загрузки залов (${hallsRes.status})`);
        if (!sourcesRes.ok) throw new Error(sourcesJson?.error || `Ошибка загрузки источников (${sourcesRes.status})`);
        if (!unsortedRes.ok) throw new Error(unsortedJson?.error || `Ошибка загрузки _unsorted (${unsortedRes.status})`);
        if (!settingsRes.ok) throw new Error(settingsJson?.error || `Ошибка загрузки настроек (${settingsRes.status})`);

        const typedHalls = hallsJson as AdminHallsResponse;
        const typedSources = sourcesJson as AdminHallSourcesResponse;
        const typedUnsorted = unsortedJson as AdminHallUnsortedResponse;
        const typedSettings = settingsJson as AdminHallSettingsResponse;

        setHalls(Array.isArray(typedHalls.halls) ? typedHalls.halls : []);
        setSources(Array.isArray(typedSources.sources) ? typedSources.sources : []);
        setUnsortedItems(Array.isArray(typedUnsorted.items) ? typedUnsorted.items : []);
        if (typedUnsorted.countsByStatus) setUnsortedCounts(typedUnsorted.countsByStatus);
        setAvailableReasons(Array.isArray(typedUnsorted.availableReasons) ? typedUnsorted.availableReasons : []);
        setAvailableUnsortedHalls(Array.isArray(typedUnsorted.availableHalls) ? typedUnsorted.availableHalls : []);

        if (typedSettings.settings) {
          setContractSettings(typedSettings.settings);
          setStrictDraft(Boolean(typedSettings.settings.hallStrictContractEnabled));
          setGraceSecDraft(String(Math.max(1, Math.round(typedSettings.settings.hallOrphanGraceMs / 1000))));
          setMaxMbDraft(String(typedSettings.settings.hallIngestMaxSegmentMb));
          setVadEnabledDraft(typedSettings.settings.hallVadEnabled ?? true);
          setVadMinRmsDraft(String(typedSettings.settings.hallVadMinRms ?? 0.008));
          setVadAdaptiveMarginDbDraft(String(typedSettings.settings.hallVadAdaptiveMarginDb ?? 6));
          setVadSilenceStopSecDraft(String(typedSettings.settings.hallVadSilenceStopSec ?? 8));
          setVadPreRollMsDraft(String(typedSettings.settings.hallVadPreRollMs ?? 1500));
          setVadMaxSegmentSecDraft(String(typedSettings.settings.hallVadMaxSegmentSec ?? 60));
          setVadMinSegmentSecDraft(String(typedSettings.settings.hallVadMinSegmentSec ?? 6));
          setDialogueWindowEnabledDraft(typedSettings.settings.hallDialogueWindowEnabled ?? true);
          setDialogueWindowMaxMinDraft(String(typedSettings.settings.hallDialogueWindowMaxMin ?? 10));
          setDialogueWindowMaxCharsDraft(String(typedSettings.settings.hallDialogueWindowMaxChars ?? 12000));
          setDialogueGapSplitSecDraft(String(typedSettings.settings.hallDialogueGapSplitSec ?? 120));
          setDialogueMinWindowSecDraft(String(typedSettings.settings.hallDialogueMinWindowSec ?? 10));
          setS3VersioningModeDraft(typedSettings.settings.hallS3VersioningMode ?? 'preserve');
          setS3VersionCleanupEnabledDraft(typedSettings.settings.hallS3VersionCleanupEnabled ?? true);
          setS3VersionRetentionHoursDraft(String(typedSettings.settings.hallS3VersionRetentionHours ?? 24));
          setS3VersionCleanupIntervalHoursDraft(String(typedSettings.settings.hallS3VersionCleanupIntervalHours ?? 6));
        }
        setRecentSegmentsCount(typedSettings.recentSegmentsCount || 0);
        setDailyStats(Array.isArray(typedSettings.dailyStats) ? typedSettings.dailyStats : []);
        setNowTick(Date.now());
      } catch (err: any) {
        setError(err?.message || 'Не удалось загрузить данные зального модуля.');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [authToken, buildUnsortedQuery]
  );

  useEffect(() => {
    void loadAllData();
  }, [authToken]);

  // Обновляем список _unsorted при смене серверных фильтров
  useEffect(() => {
    if (loading) return;
    loadUnsortedOnly().catch((err: any) => {
      setError(err?.message || 'Ошибка фильтрации _unsorted.');
    });
  }, [
    unsortedStatusFilter,
    unsortedReasonFilter,
    unsortedDateFilter,
    unsortedHallFilter,
    unsortedSourceFilter,
  ]);

  const hallById = useMemo(() => new Map(halls.map((h) => [h.id, h])), [halls]);

  // Живой пересчёт статусов и нормализованных метрик источников (ПК-донглы / телефон)
  const liveSources = useMemo(() => {
    return sources.map((src) => {
      const hall = hallById.get(src.hall_id);
      return {
        ...src,
        hall_name: hall?.name || src.hall_name || src.hall_id,
        monitor: getHallSourceMonitorStatus(hall, src, nowTick),
        metrics: getHallSourceNormalizedMetrics(src),
      };
    });
  }, [sources, hallById, nowTick]);

  const liveSummary = useMemo(
    () => summarizeHallMonitoring(halls, sources, nowTick),
    [halls, sources, nowTick]
  );

  const filteredSources = useMemo(() => {
    const query = sourceSearch.trim().toLowerCase();
    return liveSources.filter((src) => {
      if (sourceHallFilter !== 'all' && src.hall_id !== sourceHallFilter) return false;
      if (sourceStatusFilter !== 'all' && src.monitor.status !== sourceStatusFilter) return false;
      if (sourceKindFilter !== 'all' && src.kind !== sourceKindFilter) return false;
      if (query) {
        const hay = `${src.id} ${src.name} ${src.hall_id} ${src.hall_name || ''}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });
  }, [liveSources, sourceHallFilter, sourceStatusFilter, sourceKindFilter, sourceSearch]);

  const showNotice = (message: string) => {
    setNotice(message);
    window.setTimeout(() => {
      setNotice((prev) => (prev === message ? null : prev));
    }, 5000);
  };

  // ─── Обработчики мутаций (после каждого действия — обновление без перезагрузки) ───

  const handleSaveHall = async (payload: {
    id: string;
    name: string;
    description: string;
    enabled: boolean;
    heartbeat_timeout_minutes: number;
    auto_register_sources: boolean;
  }) => {
    setBusyAction(true);
    setError(null);
    try {
      const isEdit = Boolean(editingHall);
      const url = isEdit
        ? `/api/admin/halls/${encodeURIComponent(editingHall!.id)}`
        : '/api/admin/halls';
      const method = isEdit ? 'PATCH' : 'POST';

      const res = await fetch(url, {
        method,
        headers: buildAdminHeaders(authToken, true),
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Ошибка сохранения зала (${res.status})`);
      }

      setHallFormOpen(false);
      setEditingHall(null);
      await loadAllData({ silent: true });
      onConfigUpdated?.();

      if (!isEdit && typeof data.plain_token === 'string' && data.plain_token) {
        setOneTimeToken({
          hallId: data.hall?.id || payload.id,
          hallName: data.hall?.name || payload.name,
          plainToken: data.plain_token,
          tokenHint: data.hall?.ingest_token_hint,
          mode: 'created',
        });
      } else {
        showNotice(`Зал «${payload.name}» обновлён.`);
      }
    } catch (err: any) {
      setError(err?.message || 'Ошибка сохранения зала.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleConfirmRotateToken = async () => {
    if (!rotateTarget) return;
    setBusyAction(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/admin/halls/${encodeURIComponent(rotateTarget.id)}/rotate-token`,
        {
          method: 'POST',
          headers: buildAdminHeaders(authToken, true),
          body: JSON.stringify({ confirm: true }),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Ошибка перегенерации токена (${res.status})`);
      }

      const target = rotateTarget;
      setRotateTarget(null);
      await loadAllData({ silent: true });

      if (typeof data.plain_token === 'string' && data.plain_token) {
        setOneTimeToken({
          hallId: target.id,
          hallName: target.name,
          plainToken: data.plain_token,
          tokenHint: data.hall?.ingest_token_hint,
          mode: 'rotated',
        });
      }
    } catch (err: any) {
      setError(err?.message || 'Ошибка перегенерации токена.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleConfirmDeleteHall = async () => {
    if (!deleteHallTarget) return;
    setBusyAction(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/admin/halls/${encodeURIComponent(deleteHallTarget.id)}?confirm=true`,
        {
          method: 'DELETE',
          headers: buildAdminHeaders(authToken, true),
          body: JSON.stringify({ confirm: true }),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Не удалось удалить зал (${res.status})`);
      }

      const removedName = deleteHallTarget.name;
      setDeleteHallTarget(null);
      await loadAllData({ silent: true });
      onConfigUpdated?.();
      showNotice(`Зал «${removedName}» удалён. Физические S3-файлы сохранены.`);
    } catch (err: any) {
      setError(err?.message || 'Ошибка удаления зала.');
      setDeleteHallTarget(null);
    } finally {
      setBusyAction(false);
    }
  };

  const handleSaveSource = async (payload: {
    id: string;
    hall_id: string;
    current_hall_id?: string;
    name: string;
    kind: HallSourceKind;
    enabled: boolean;
  }) => {
    setBusyAction(true);
    setError(null);
    try {
      const isEdit = Boolean(editingSource);
      const url = isEdit
        ? `/api/admin/hall-sources/${encodeURIComponent(editingSource!.id)}`
        : '/api/admin/hall-sources';
      const method = isEdit ? 'PATCH' : 'POST';

      const res = await fetch(url, {
        method,
        headers: buildAdminHeaders(authToken, true),
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Ошибка сохранения источника (${res.status})`);
      }

      setSourceFormOpen(false);
      setEditingSource(null);
      setDefaultSourceHallId(undefined);
      await loadAllData({ silent: true });
      showNotice(
        isEdit
          ? `Источник «${payload.name}» обновлён.`
          : `Источник «${payload.name}» добавлен в зал ${payload.hall_id}.`
      );
    } catch (err: any) {
      setError(err?.message || 'Ошибка сохранения источника.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleToggleSourceEnabled = async (src: AdminHallSourceItem) => {
    setBusyAction(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/hall-sources/${encodeURIComponent(src.id)}`, {
        method: 'PATCH',
        headers: buildAdminHeaders(authToken, true),
        body: JSON.stringify({
          current_hall_id: src.hall_id,
          enabled: !src.enabled,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Не удалось изменить статус источника (${res.status})`);
      }
      await loadAllData({ silent: true });
      showNotice(
        !src.enabled
          ? `Источник «${src.name}» включён.`
          : `Источник «${src.name}» отключён.`
      );
    } catch (err: any) {
      setError(err?.message || 'Ошибка обновления источника.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleConfirmDeleteSource = async () => {
    if (!deleteSourceTarget) return;
    setBusyAction(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/admin/hall-sources/${encodeURIComponent(deleteSourceTarget.id)}?hall_id=${encodeURIComponent(
          deleteSourceTarget.hall_id
        )}`,
        {
          method: 'DELETE',
          headers: buildAdminHeaders(authToken),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Не удалось удалить источник (${res.status})`);
      }
      const deletedName = deleteSourceTarget.name;
      setDeleteSourceTarget(null);
      await loadAllData({ silent: true });
      showNotice(`Источник «${deletedName}» удалён из реестра.`);
    } catch (err: any) {
      setError(err?.message || 'Ошибка удаления источника.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleAssignUnsorted = async (payload: {
    unsortedId: string;
    hall_id: string;
    source_id: string;
    auto_create_source: boolean;
    trigger_poll: boolean;
  }) => {
    setBusyAction(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/admin/hall-unsorted/${encodeURIComponent(payload.unsortedId)}/assign`,
        {
          method: 'POST',
          headers: buildAdminHeaders(authToken, true),
          body: JSON.stringify({
            hall_id: payload.hall_id,
            source_id: payload.source_id,
            auto_create_source: payload.auto_create_source,
            trigger_poll: payload.trigger_poll,
          }),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Ошибка привязки сегмента (${res.status})`);
      }

      setAssigningItem(null);
      await loadAllData({ silent: true });
      const pollNote = data.pollTriggered
        ? ' Поллер повторной обработки запущен.'
        : data.pollError
        ? ` Предупреждение поллера: ${data.pollError}`
        : '';
      showNotice(
        `Сегмент переназначен в ${payload.hall_id}/${payload.source_id}.${pollNote}`
      );
    } catch (err: any) {
      setError(err?.message || 'Ошибка переназначения сегмента.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleConfirmDeleteUnsorted = async () => {
    if (!deleteUnsortedTarget) return;
    setBusyAction(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/admin/hall-unsorted/${encodeURIComponent(deleteUnsortedTarget.id)}`,
        {
          method: 'DELETE',
          headers: buildAdminHeaders(authToken),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Не удалось удалить объект (${res.status})`);
      }
      setDeleteUnsortedTarget(null);
      await loadAllData({ silent: true });
      showNotice('Объект удалён из карантина _unsorted/.');
    } catch (err: any) {
      setError(err?.message || 'Ошибка удаления объекта _unsorted.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleSaveContractSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    setError(null);
    try {
      const graceSec = Number.parseInt(graceSecDraft, 10);
      const maxMb = Number.parseInt(maxMbDraft, 10);
      const vadMinRms = Number.parseFloat(vadMinRmsDraft);
      const vadAdaptiveMarginDb = Number.parseFloat(vadAdaptiveMarginDbDraft);
      const vadSilenceStopSec = Number.parseFloat(vadSilenceStopSecDraft);
      const vadPreRollMs = Number.parseInt(vadPreRollMsDraft, 10);
      const vadMaxSegmentSec = Number.parseInt(vadMaxSegmentSecDraft, 10);
      const vadMinSegmentSec = Number.parseFloat(vadMinSegmentSecDraft);
      const dialogueWindowMaxMin = Number.parseInt(dialogueWindowMaxMinDraft, 10);
      const dialogueWindowMaxChars = Number.parseInt(dialogueWindowMaxCharsDraft, 10);
      const dialogueGapSplitSec = Number.parseInt(dialogueGapSplitSecDraft, 10);
      const dialogueMinWindowSec = Number.parseInt(dialogueMinWindowSecDraft, 10);
      const s3VersionRetentionHours = Number.parseInt(s3VersionRetentionHoursDraft, 10);
      const s3VersionCleanupIntervalHours = Number.parseInt(s3VersionCleanupIntervalHoursDraft, 10);

      if (!Number.isInteger(graceSec) || graceSec < 1 || graceSec > 3600) {
        throw new Error('Буфер ожидания пары должен быть целым числом от 1 до 3600 секунд.');
      }
      if (!Number.isInteger(maxMb) || maxMb < 1 || maxMb > 200) {
        throw new Error('Максимальный размер сегмента должен быть целым числом от 1 до 200 МБ.');
      }
      if (!Number.isFinite(vadMinRms) || vadMinRms < 0.002 || vadMinRms > 0.25) {
        throw new Error('Минимальный порог RMS должен быть числом от 0.002 до 0.25.');
      }
      if (!Number.isFinite(vadAdaptiveMarginDb) || vadAdaptiveMarginDb < 3 || vadAdaptiveMarginDb > 24) {
        throw new Error('Адаптивный запас VAD над фоном должен быть от 3 до 24 дБ.');
      }
      if (!Number.isFinite(vadSilenceStopSec) || vadSilenceStopSec < 2 || vadSilenceStopSec > 30) {
        throw new Error('Пауза тишины после речи должна быть от 2 до 30 секунд.');
      }
      if (!Number.isInteger(vadPreRollMs) || vadPreRollMs < 500 || vadPreRollMs > 3000) {
        throw new Error('Пре-ролл буфер до начала речи должен быть от 500 до 3000 мс.');
      }
      if (!Number.isInteger(vadMaxSegmentSec) || vadMaxSegmentSec < 15 || vadMaxSegmentSec > 60) {
        throw new Error('Макс. длина непрерывного сегмента должна быть от 15 до 60 секунд.');
      }
      if (!Number.isFinite(vadMinSegmentSec) || vadMinSegmentSec < 0 || vadMinSegmentSec > 20) {
        throw new Error('Мин. длительность отправляемого сегмента должна быть от 0 до 20 секунд.');
      }
      if (!Number.isInteger(dialogueWindowMaxMin) || dialogueWindowMaxMin < 2 || dialogueWindowMaxMin > 30) {
        throw new Error('Макс. длительность диалогового окна должна быть от 2 до 30 минут.');
      }
      if (!Number.isInteger(dialogueWindowMaxChars) || dialogueWindowMaxChars < 2000 || dialogueWindowMaxChars > 100000) {
        throw new Error('Лимит текста на диалоговое окно должен быть от 2000 до 100000 символов.');
      }
      if (!Number.isInteger(dialogueGapSplitSec) || dialogueGapSplitSec < 60 || dialogueGapSplitSec > 1800) {
        throw new Error('Порог тишины для разрыва диалогового окна должен быть от 60 до 1800 секунд.');
      }
      if (!Number.isInteger(dialogueMinWindowSec) || dialogueMinWindowSec < 0 || dialogueMinWindowSec > 60) {
        throw new Error('Мин. длительность окна для отправки в ASR/GigaChat должна быть от 0 до 60 секунд.');
      }
      if (!Number.isInteger(s3VersionRetentionHours) || s3VersionRetentionHours < 0 || s3VersionRetentionHours > 720) {
        throw new Error('Порог хранения неактуальных версий S3 должен быть целым числом от 0 до 720 часов.');
      }
      if (
        !Number.isInteger(s3VersionCleanupIntervalHours) ||
        s3VersionCleanupIntervalHours < 1 ||
        s3VersionCleanupIntervalHours > 24
      ) {
        throw new Error('Интервал очистки неактуальных версий S3 должен быть целым числом от 1 до 24 часов.');
      }

      const res = await fetch('/api/admin/hall-settings', {
        method: 'PATCH',
        headers: buildAdminHeaders(authToken, true),
        body: JSON.stringify({
          hallStrictContractEnabled: strictDraft,
          hallOrphanGraceMs: graceSec * 1000,
          hallIngestMaxSegmentMb: maxMb,
          hallVadEnabled: vadEnabledDraft,
          hallVadMinRms: vadMinRms,
          hallVadAdaptiveMarginDb: vadAdaptiveMarginDb,
          hallVadSilenceStopSec: vadSilenceStopSec,
          hallVadPreRollMs: vadPreRollMs,
          hallVadMaxSegmentSec: vadMaxSegmentSec,
          hallVadMinSegmentSec: vadMinSegmentSec,
          hallDialogueWindowEnabled: dialogueWindowEnabledDraft,
          hallDialogueWindowMaxMin: dialogueWindowMaxMin,
          hallDialogueWindowMaxChars: dialogueWindowMaxChars,
          hallDialogueGapSplitSec: dialogueGapSplitSec,
          hallDialogueMinWindowSec: dialogueMinWindowSec,
          hallS3VersioningMode: s3VersioningModeDraft,
          hallS3VersionCleanupEnabled: s3VersionCleanupEnabledDraft,
          hallS3VersionRetentionHours: s3VersionRetentionHours,
          hallS3VersionCleanupIntervalHours: s3VersionCleanupIntervalHours,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Ошибка сохранения настроек (${res.status})`);
      }

      await loadAllData({ silent: true });
      onConfigUpdated?.();
      const verSuffix = data?.s3VersioningApplyResult?.versioningChangedByApp
        ? ` Статус версионирования бакета S3 обновлён: ${data.s3VersioningApplyResult.versioningStatus}.`
        : '';
      showNotice(`Настройки контракта, VAD, окон и очистки версий S3 сохранены.${verSuffix}`);
    } catch (err: any) {
      setError(err?.message || 'Ошибка сохранения настроек зального модуля.');
    } finally {
      setSavingSettings(false);
    }
  };

  const handleRunS3VersionCleanupNow = async () => {
    setRunningS3VersionCleanup(true);
    setError(null);
    try {
      const retentionHours = Number.parseInt(s3VersionRetentionHoursDraft, 10);
      if (!Number.isInteger(retentionHours) || retentionHours < 0 || retentionHours > 720) {
        throw new Error('Порог хранения неактуальных версий S3 должен быть целым числом от 0 до 720 часов.');
      }

      const res = await fetch('/api/admin/hall-s3-versions/cleanup', {
        method: 'POST',
        headers: buildAdminHeaders(authToken, true),
        body: JSON.stringify({ retentionHours }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Ошибка очистки неактуальных версий S3 (${res.status})`);
      }

      await loadAllData({ silent: true });
      const r = data?.result;
      if (r?.skippedBusy) {
        showNotice('Очистка неактуальных версий S3 уже выполняется в фоне.');
      } else if (r && !r.s3Configured) {
        showNotice('S3 хранилище не настроено — очистка версий пропущена.');
      } else if (r) {
        showNotice(
          `Очистка версий S3 завершена: удалено версий ${r.deletedVersions}, delete markers ${r.deletedMarkers}, освобождено ${formatBytesRu(
            r.freedBytes
          )} (актуальные версии сохранены: ${r.skippedCurrentVersions}).`
        );
      } else {
        showNotice('Очистка неактуальных версий S3 завершена.');
      }
    } catch (err: any) {
      setError(err?.message || 'Не удалось выполнить очистку неактуальных версий S3.');
    } finally {
      setRunningS3VersionCleanup(false);
    }
  };

  const resetUnsortedFilters = () => {
    setUnsortedStatusFilter('pending');
    setUnsortedReasonFilter('');
    setUnsortedDateFilter('');
    setUnsortedHallFilter('');
    setUnsortedSourceFilter('');
  };

  const hasSettingsChanges = Boolean(
    contractSettings &&
      (strictDraft !== contractSettings.hallStrictContractEnabled ||
        Number.parseInt(graceSecDraft, 10) * 1000 !== contractSettings.hallOrphanGraceMs ||
        Number.parseInt(maxMbDraft, 10) !== contractSettings.hallIngestMaxSegmentMb ||
        vadEnabledDraft !== (contractSettings.hallVadEnabled ?? true) ||
        Math.abs((Number.parseFloat(vadMinRmsDraft) || 0) - (contractSettings.hallVadMinRms ?? 0.008)) > 0.00005 ||
        Math.abs((Number.parseFloat(vadAdaptiveMarginDbDraft) || 0) - (contractSettings.hallVadAdaptiveMarginDb ?? 6)) > 0.05 ||
        Math.abs((Number.parseFloat(vadSilenceStopSecDraft) || 0) - (contractSettings.hallVadSilenceStopSec ?? 8)) > 0.05 ||
        Number.parseInt(vadPreRollMsDraft, 10) !== (contractSettings.hallVadPreRollMs ?? 1500) ||
        Number.parseInt(vadMaxSegmentSecDraft, 10) !== (contractSettings.hallVadMaxSegmentSec ?? 60) ||
        Math.abs((Number.parseFloat(vadMinSegmentSecDraft) || 0) - (contractSettings.hallVadMinSegmentSec ?? 6)) > 0.05 ||
        dialogueWindowEnabledDraft !== (contractSettings.hallDialogueWindowEnabled ?? true) ||
        Number.parseInt(dialogueWindowMaxMinDraft, 10) !== (contractSettings.hallDialogueWindowMaxMin ?? 10) ||
        Number.parseInt(dialogueWindowMaxCharsDraft, 10) !== (contractSettings.hallDialogueWindowMaxChars ?? 12000) ||
        Number.parseInt(dialogueGapSplitSecDraft, 10) !== (contractSettings.hallDialogueGapSplitSec ?? 120) ||
        Number.parseInt(dialogueMinWindowSecDraft, 10) !== (contractSettings.hallDialogueMinWindowSec ?? 10) ||
        s3VersioningModeDraft !== (contractSettings.hallS3VersioningMode ?? 'preserve') ||
        s3VersionCleanupEnabledDraft !== (contractSettings.hallS3VersionCleanupEnabled ?? true) ||
        Number.parseInt(s3VersionRetentionHoursDraft, 10) !== (contractSettings.hallS3VersionRetentionHours ?? 24) ||
        Number.parseInt(s3VersionCleanupIntervalHoursDraft, 10) !==
          (contractSettings.hallS3VersionCleanupIntervalHours ?? 6))
  );

  return (
    <div className="space-y-6 text-left" id="admin-hall-management-root">
      {/* Верхняя строка: заголовок, живая сводка и кнопка обновления */}
      <div className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div>
            <h3 className="text-lg font-semibold text-slate-900">
              Залы, источники и контракт записи
            </h3>
            <p className="mt-1 text-xs text-slate-500">
              Реестр залов, контроль активности источников по heartbeat, разбор карантина{' '}
              <span className="font-mono text-slate-700">_unsorted/</span> и параметры приёма сегментов.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void loadAllData({ silent: true })}
              disabled={refreshing || loading}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              Обновить статусы
            </button>
          </div>
        </div>

        {/* Сводные показатели (единая плоская сетка с разделителями, tabular-nums) */}
        <div className="mt-5 grid grid-cols-2 sm:grid-cols-5 divide-y sm:divide-y-0 sm:divide-x divide-slate-200 border-t border-slate-200 pt-4">
          <div className="py-2 sm:py-0 sm:pr-4">
            <div className="text-xs text-slate-500">Залы</div>
            <div className="mt-1 font-mono text-xl font-semibold text-slate-900 tabular-nums">
              {halls.length}
            </div>
            <div className="text-[11px] text-slate-500 tabular-nums">
              активных: {halls.filter((h) => h.enabled).length}
            </div>
          </div>

          <div className="py-2 sm:py-0 sm:px-4">
            <div className="text-xs text-slate-500">Источники в сети</div>
            <div className="mt-1 font-mono text-xl font-semibold text-emerald-700 tabular-nums">
              {liveSummary.onlineCount}
            </div>
            <div className="text-[11px] text-slate-500 tabular-nums">
              всего: {liveSummary.totalSources}
            </div>
          </div>

          <div className="py-2 sm:py-0 sm:px-4">
            <div className="text-xs text-slate-500">Молчат (превышен порог)</div>
            <div
              className={`mt-1 font-mono text-xl font-semibold tabular-nums ${
                liveSummary.silentCount > 0 ? 'text-red-700' : 'text-slate-900'
              }`}
            >
              {liveSummary.silentCount}
            </div>
            <div className="text-[11px] text-slate-500">
              {liveSummary.silentCount > 0 ? 'требуют проверки' : 'все в норме'}
            </div>
          </div>

          <div className="py-2 sm:py-0 sm:px-4">
            <div className="text-xs text-slate-500">Не выходили на связь</div>
            <div className="mt-1 font-mono text-xl font-semibold text-slate-700 tabular-nums">
              {liveSummary.neverSeenCount}
            </div>
            <div className="text-[11px] text-slate-500 tabular-nums">
              отключены: {liveSummary.disabledCount}
            </div>
          </div>

          <div className="py-2 sm:py-0 sm:pl-4 col-span-2 sm:col-span-1">
            <div className="text-xs text-slate-500">Карантин _unsorted</div>
            <div
              className={`mt-1 font-mono text-xl font-semibold tabular-nums ${
                unsortedCounts.pending > 0 ? 'text-amber-700' : 'text-slate-900'
              }`}
            >
              {unsortedCounts.pending}
            </div>
            <div className="text-[11px] text-slate-500">
              {contractSettings?.hallStrictContractEnabled ? 'строгий контракт' : 'совместимый режим'}
            </div>
          </div>
        </div>

        {/* Подвкладки зального модуля */}
        <div className="mt-5 flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1">
          <button
            type="button"
            onClick={() => setSubTab('halls')}
            className={`px-3.5 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              subTab === 'halls'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
            id="hall-subtab-halls"
          >
            Залы ({halls.length})
          </button>

          <button
            type="button"
            onClick={() => setSubTab('sources')}
            className={`px-3.5 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              subTab === 'sources'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
            id="hall-subtab-sources"
          >
            Источники ({liveSources.length}
            {liveSummary.silentCount > 0 ? ` · молчат: ${liveSummary.silentCount}` : ''})
          </button>

          <button
            type="button"
            onClick={() => setSubTab('unsorted')}
            className={`px-3.5 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              subTab === 'unsorted'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
            id="hall-subtab-unsorted"
          >
            Неразобранное ({unsortedCounts.pending})
          </button>

          <button
            type="button"
            onClick={() => setSubTab('settings')}
            className={`px-3.5 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 ${
              subTab === 'settings'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
            id="hall-subtab-settings"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            Настройки зального модуля
          </button>
        </div>
      </div>

      {/* Уведомления об ошибках и успешных действиях */}
      {error && (
        <div className="flex items-start justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-900">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={() => setError(null)}
            className="text-red-500 hover:text-red-800"
            aria-label="Скрыть ошибку"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {notice && (
        <div className="flex items-start justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs text-emerald-900">
          <div className="flex items-start gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
            <span>{notice}</span>
          </div>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-emerald-600 hover:text-emerald-900"
            aria-label="Скрыть уведомление"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Состояние первичной загрузки */}
      {loading ? (
        <div className="rounded-xl border border-slate-200 bg-white p-6 space-y-3">
          <div className="h-5 w-48 rounded bg-slate-100" />
          <div className="h-10 w-full rounded bg-slate-100" />
          <div className="h-10 w-full rounded bg-slate-100" />
          <div className="h-10 w-full rounded bg-slate-100" />
        </div>
      ) : (
        <>
          {/* ─── ПОДВКЛАДКА 1: ЗАЛЫ ─── */}
          {subTab === 'halls' && (
            <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-6 py-4 border-b border-slate-200">
                <div>
                  <h4 className="text-sm font-semibold text-slate-900">Реестр залов</h4>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Каждый зал имеет отдельный токен подключения, порог тишины и правило саморегистрации.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setEditingHall(null);
                    setHallFormOpen(true);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
                >
                  <Plus className="w-4 h-4" />
                  Добавить зал
                </button>
              </div>

              {halls.length === 0 ? (
                <div className="px-6 py-12 text-center">
                  <p className="text-sm text-slate-600">Залы ещё не созданы.</p>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingHall(null);
                      setHallFormOpen(true);
                    }}
                    className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
                  >
                    <Plus className="w-4 h-4" /> Создать первый зал
                  </button>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-medium text-slate-500">
                        <th className="py-3 pl-6 pr-3">Зал</th>
                        <th className="py-3 px-3">Состояние</th>
                        <th className="py-3 px-3">Источники и мониторинг</th>
                        <th className="py-3 px-3">Параметры приёма</th>
                        <th className="py-3 px-3">Токен (маска)</th>
                        <th className="py-3 pl-3 pr-6 text-right">Действия</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-xs">
                      {halls.map((hall) => {
                        const hallSources = liveSources.filter((s) => s.hall_id === hall.id);
                        const hallMon = summarizeHallMonitoring([hall], hallSources, nowTick);
                        const silentNames = hallSources
                          .filter((s) => s.monitor.status === 'silent')
                          .map((s) => `${s.name} (${s.monitor.silentMinutes ?? 0} мин)`);

                        return (
                          <tr key={hall.id} className="hover:bg-slate-50/70 transition-colors">
                            <td className="py-3.5 pl-6 pr-3 align-top">
                              <div className="font-semibold text-slate-900">{hall.name}</div>
                              <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-500">
                                <span className="font-mono text-slate-700">{hall.id}</span>
                                {hall.description && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="truncate max-w-[220px]" title={hall.description}>
                                      {hall.description}
                                    </span>
                                  </>
                                )}
                              </div>
                            </td>

                            <td className="py-3.5 px-3 align-top whitespace-nowrap">
                              <span
                                className={
                                  hall.enabled
                                    ? 'font-medium text-emerald-700'
                                    : 'font-medium text-slate-400'
                                }
                              >
                                {hall.enabled ? 'Активен' : 'Отключён'}
                              </span>
                            </td>

                            <td className="py-3.5 px-3 align-top">
                              <div className="flex flex-wrap items-center gap-1.5 tabular-nums">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setSourceHallFilter(hall.id);
                                    setSourceStatusFilter('all');
                                    setSubTab('sources');
                                  }}
                                  className="font-medium text-slate-900 underline decoration-slate-300 underline-offset-2 hover:decoration-slate-900"
                                >
                                  Всего: {hallMon.totalSources}
                                </button>
                                <span aria-hidden="true" className="text-slate-300">·</span>
                                <span className="text-emerald-700">в сети: {hallMon.onlineCount}</span>
                                {hallMon.silentCount > 0 && (
                                  <>
                                    <span aria-hidden="true" className="text-slate-300">·</span>
                                    <span className="font-semibold text-red-700">
                                      молчат: {hallMon.silentCount}
                                    </span>
                                  </>
                                )}
                                {hallMon.neverSeenCount > 0 && (
                                  <>
                                    <span aria-hidden="true" className="text-slate-300">·</span>
                                    <span className="text-slate-500">
                                      не выходили: {hallMon.neverSeenCount}
                                    </span>
                                  </>
                                )}
                              </div>
                              {silentNames.length > 0 && (
                                <div className="mt-1 text-[11px] text-red-700">
                                  Молчат: {silentNames.join(', ')}
                                </div>
                              )}
                            </td>

                            <td className="py-3.5 px-3 align-top text-slate-600 tabular-nums">
                              <div>Порог тишины: {hall.heartbeat_timeout_minutes} мин</div>
                              <div className="mt-0.5 text-[11px] text-slate-500">
                                Саморегистрация:{' '}
                                <span className="text-slate-700 font-medium">
                                  {hall.auto_register_sources ? 'включена' : 'выключена (карантин)'}
                                </span>
                              </div>
                            </td>

                            <td className="py-3.5 px-3 align-top">
                              <div className="font-mono text-[11px] text-slate-800">
                                {hall.ingest_token_hint || 'не выдан'}
                              </div>
                              <div className="mt-0.5 text-[11px] text-slate-400 tabular-nums">
                                {hall.ingest_token_updated_at
                                  ? `обновлён ${formatDateTimeRu(hall.ingest_token_updated_at)}`
                                  : '—'}
                              </div>
                            </td>

                            <td className="py-3.5 pl-3 pr-6 align-top text-right">
                              <div className="inline-flex items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingHall(hall);
                                    setHallFormOpen(true);
                                  }}
                                  disabled={busyAction}
                                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                                >
                                  <Pencil className="w-3.5 h-3.5" />
                                  Изменить
                                </button>

                                <button
                                  type="button"
                                  onClick={() => setRotateTarget(hall)}
                                  disabled={busyAction}
                                  className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] font-medium text-amber-900 hover:bg-amber-100 whitespace-nowrap"
                                  title="Перегенерировать токен подключения зала"
                                >
                                  <KeyRound className="w-3.5 h-3.5" />
                                  Новый токен
                                </button>

                                <button
                                  type="button"
                                  onClick={() => setDeleteHallTarget(hall)}
                                  disabled={busyAction}
                                  className="inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white p-1.5 text-slate-500 hover:border-red-200 hover:bg-red-50 hover:text-red-700"
                                  title={
                                    hallSources.length > 0
                                      ? `К залу привязано источников: ${hallSources.length}. Сначала перенесите или удалите их.`
                                      : 'Удалить зал'
                                  }
                                  aria-label={`Удалить зал ${hall.name}`}
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* ─── ПОДВКЛАДКА 2: ИСТОЧНИКИ ─── */}
          {subTab === 'sources' && (
            <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-6 py-4 border-b border-slate-200">
                <div>
                  <h4 className="text-sm font-semibold text-slate-900">
                    Источники записи и мониторинг активности
                  </h4>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Статус рассчитывается по времени последнего контакта (<span className="font-mono">last_seen_at</span>) и порогу тишины зала.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      setConnectInitialHallId(
                        sourceHallFilter !== 'all' ? sourceHallFilter : halls[0]?.id
                      );
                      setConnectInitialSourceId(undefined);
                      setConnectModalOpen(true);
                    }}
                    disabled={halls.length === 0}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                    id="hall-sources-how-to-connect-btn"
                  >
                    <Plug className="w-3.5 h-3.5" />
                    Как подключить
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setEditingSource(null);
                      setDefaultSourceHallId(sourceHallFilter !== 'all' ? sourceHallFilter : undefined);
                      setSourceFormOpen(true);
                    }}
                    disabled={halls.length === 0}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                  >
                    <Plus className="w-4 h-4" />
                    Добавить источник
                  </button>
                </div>
              </div>

              {/* Фильтры источников */}
              <div className="flex flex-wrap items-center gap-3 px-6 py-3 border-b border-slate-100 bg-slate-50/70 text-xs">
                <div className="relative flex-1 min-w-[180px] max-w-xs">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={sourceSearch}
                    onChange={(e) => setSourceSearch(e.target.value)}
                    placeholder="Поиск по source_id или названию"
                    className="w-full rounded-lg border border-slate-200 bg-white pl-8 pr-3 py-1.5 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                  />
                </div>

                <select
                  value={sourceHallFilter}
                  onChange={(e) => setSourceHallFilter(e.target.value)}
                  className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-700 focus:border-slate-900 focus:outline-none"
                  aria-label="Фильтр по залу"
                >
                  <option value="all">Все залы</option>
                  {halls.map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.name} ({h.id})
                    </option>
                  ))}
                </select>

                <select
                  value={sourceStatusFilter}
                  onChange={(e) => setSourceStatusFilter(e.target.value as 'all' | HallSourceMonitorStatus)}
                  className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-700 focus:border-slate-900 focus:outline-none"
                  aria-label="Фильтр по статусу"
                >
                  <option value="all">Все статусы</option>
                  <option value="online">В сети (online)</option>
                  <option value="silent">Молчат (silent)</option>
                  <option value="never_seen">Не выходили (never_seen)</option>
                  <option value="disabled">Отключены (disabled)</option>
                </select>

                <select
                  value={sourceKindFilter}
                  onChange={(e) => setSourceKindFilter(e.target.value as 'all' | HallSourceKind)}
                  className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-700 focus:border-slate-900 focus:outline-none"
                  aria-label="Фильтр по типу"
                >
                  <option value="all">Все типы</option>
                  {SOURCE_KIND_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>

                {(sourceHallFilter !== 'all' ||
                  sourceStatusFilter !== 'all' ||
                  sourceKindFilter !== 'all' ||
                  sourceSearch) && (
                  <button
                    type="button"
                    onClick={() => {
                      setSourceHallFilter('all');
                      setSourceStatusFilter('all');
                      setSourceKindFilter('all');
                      setSourceSearch('');
                    }}
                    className="text-xs font-medium text-slate-600 underline hover:text-slate-900 whitespace-nowrap"
                  >
                    Сбросить
                  </button>
                )}
              </div>

              {filteredSources.length === 0 ? (
                <div className="px-6 py-12 text-center text-xs text-slate-500">
                  По выбранным фильтрам источники не найдены.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-medium text-slate-500">
                        <th className="py-3 pl-6 pr-3">Источник</th>
                        <th className="py-3 px-3">Зал</th>
                        <th className="py-3 px-3">Тип</th>
                        <th className="py-3 px-3">Статус мониторинга</th>
                        <th className="py-3 px-3">Последний контакт</th>
                        <th className="py-3 px-3 text-right">Сегментов</th>
                        <th className="py-3 pl-3 pr-6 text-right">Действия</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-xs">
                      {filteredSources.map((src) => {
                        const statusView = formatMonitorStatusText(src.monitor);
                        return (
                          <tr
                            key={`${src.hall_id}:${src.id}`}
                            className={`transition-colors ${
                              src.monitor.status === 'silent'
                                ? 'bg-red-50/40 hover:bg-red-50/70'
                                : 'hover:bg-slate-50/70'
                            }`}
                          >
                            <td className="py-3.5 pl-6 pr-3 align-top">
                              <div className="font-semibold text-slate-900">{src.name}</div>
                              <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-500">
                                <span className="font-mono text-slate-700">{src.id}</span>
                                {src.self_registered && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span>саморегистрация</span>
                                  </>
                                )}
                              </div>
                            </td>

                            <td className="py-3.5 px-3 align-top">
                              <div className="text-slate-900 font-medium">{src.hall_name}</div>
                              <div className="font-mono text-[11px] text-slate-500">{src.hall_id}</div>
                            </td>

                            <td className="py-3.5 px-3 align-top text-slate-600">
                              <div className="whitespace-nowrap">
                                {SOURCE_KIND_LABELS[src.kind] || src.kind}
                              </div>
                              {(src.metrics.source.host || src.metrics.source.device_model) && (
                                <div className="mt-0.5 text-[11px] text-slate-400 truncate max-w-[180px]">
                                  {src.metrics.source.host || src.metrics.source.device_model}
                                </div>
                              )}
                            </td>

                            <td className="py-3.5 px-3 align-top">
                              <div className={statusView.toneClass}>{statusView.primary}</div>
                              <div className="mt-0.5 text-[11px] text-slate-500 tabular-nums">
                                {statusView.secondary}
                              </div>
                              {(src.metrics.clock_synced || src.metrics.vad_enabled !== null || src.metrics.queue_pending > 0) && (
                                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-slate-500 font-mono tabular-nums">
                                  {src.metrics.clock_synced && src.metrics.clock_offset_ms !== null && (
                                    <span
                                      className={
                                        Math.abs(src.metrics.clock_offset_ms) >= 5000
                                          ? 'text-amber-700 font-semibold'
                                          : 'text-slate-500'
                                      }
                                      title="Смещение часов клиента относительно сервера"
                                    >
                                      Δt {src.metrics.clock_offset_ms >= 0 ? '+' : ''}
                                      {src.metrics.clock_offset_ms} мс
                                    </span>
                                  )}
                                  {src.metrics.vad_enabled !== null && (
                                    <span>VAD {src.metrics.vad_enabled ? 'on' : 'off'}</span>
                                  )}
                                  {src.metrics.queue_pending > 0 && (
                                    <span className="text-amber-700">
                                      очередь: {src.metrics.queue_pending}
                                    </span>
                                  )}
                                </div>
                              )}
                            </td>

                            <td className="py-3.5 px-3 align-top font-mono text-[11px] text-slate-700 tabular-nums whitespace-nowrap">
                              <div>{formatDateTimeRu(src.last_seen_at)}</div>
                              {src.last_segment_at && (
                                <div className="mt-0.5 font-sans text-[11px] text-slate-400">
                                  сегмент: {formatDateTimeRu(src.last_segment_at)}
                                </div>
                              )}
                            </td>

                            <td className="py-3.5 px-3 align-top text-right font-mono text-slate-800 tabular-nums">
                              {src.total_segments ?? 0}
                            </td>

                            <td className="py-3.5 pl-3 pr-6 align-top text-right">
                              <div className="inline-flex items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setConnectInitialHallId(src.hall_id);
                                    setConnectInitialSourceId(src.id);
                                    setConnectModalOpen(true);
                                  }}
                                  disabled={busyAction}
                                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                                  title="Сгенерировать конфиг и инструкцию подключения для этого источника"
                                >
                                  <Plug className="w-3.5 h-3.5" />
                                  Подключить
                                </button>

                                <button
                                  type="button"
                                  onClick={() => void handleToggleSourceEnabled(src)}
                                  disabled={busyAction}
                                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                                >
                                  {src.enabled ? 'Отключить' : 'Включить'}
                                </button>

                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingSource(src);
                                    setSourceFormOpen(true);
                                  }}
                                  disabled={busyAction}
                                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                                >
                                  <Pencil className="w-3.5 h-3.5" />
                                  Изменить
                                </button>

                                <button
                                  type="button"
                                  onClick={() => setDeleteSourceTarget(src)}
                                  disabled={busyAction}
                                  className="inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white p-1.5 text-slate-500 hover:border-red-200 hover:bg-red-50 hover:text-red-700"
                                  aria-label={`Удалить источник ${src.name}`}
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* ─── ПОДВКЛАДКА 3: НЕРАЗОБРАННОЕ (_unsorted) ─── */}
          {subTab === 'unsorted' && (
            <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-6 py-4 border-b border-slate-200">
                <div>
                  <h4 className="text-sm font-semibold text-slate-900">
                    Карантин <span className="font-mono">_unsorted/</span>
                  </h4>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Сюда попадают объекты с нарушениями контракта, осиротевшие файлы и сегменты незарегистрированных источников.
                  </p>
                </div>
                <div className="text-xs text-slate-500 tabular-nums whitespace-nowrap">
                  Ожидают: <span className="font-semibold text-slate-900">{unsortedCounts.pending}</span>
                  {' · '}Переназначено: <span className="text-slate-700">{unsortedCounts.reassigned}</span>
                  {' · '}Удалено: <span className="text-slate-700">{unsortedCounts.deleted}</span>
                </div>
              </div>

              {/* Фильтры _unsorted: статус, причина, дата, зал, источник */}
              <div className="flex flex-wrap items-center gap-2.5 px-6 py-3 border-b border-slate-100 bg-slate-50/70 text-xs">
                <select
                  value={unsortedStatusFilter}
                  onChange={(e) => setUnsortedStatusFilter(e.target.value as 'all' | HallUnsortedStatus)}
                  className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-700 focus:border-slate-900 focus:outline-none"
                  aria-label="Статус _unsorted"
                >
                  <option value="pending">Ожидают разбора ({unsortedCounts.pending})</option>
                  <option value="reassigned">Переназначены ({unsortedCounts.reassigned})</option>
                  <option value="deleted">Удалены ({unsortedCounts.deleted})</option>
                  <option value="all">Все статусы</option>
                </select>

                <select
                  value={unsortedReasonFilter}
                  onChange={(e) => setUnsortedReasonFilter(e.target.value)}
                  className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-700 focus:border-slate-900 focus:outline-none max-w-[240px]"
                  aria-label="Причина попадания"
                >
                  <option value="">Все причины</option>
                  {availableReasons.map((r) => (
                    <option key={r} value={r}>
                      {getUnsortedReasonLabel(r)}
                    </option>
                  ))}
                </select>

                <input
                  type="date"
                  value={unsortedDateFilter}
                  onChange={(e) => setUnsortedDateFilter(e.target.value)}
                  className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs text-slate-700 focus:border-slate-900 focus:outline-none"
                  aria-label="Фильтр по дате"
                />

                <select
                  value={unsortedHallFilter}
                  onChange={(e) => setUnsortedHallFilter(e.target.value)}
                  className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-700 focus:border-slate-900 focus:outline-none"
                  aria-label="Фильтр по залу"
                >
                  <option value="">Все залы</option>
                  {Array.from(new Set([...halls.map((h) => h.id), ...availableUnsortedHalls]))
                    .sort()
                    .map((hid) => (
                      <option key={hid} value={hid}>
                        {hallById.get(hid)?.name ? `${hallById.get(hid)!.name} (${hid})` : hid}
                      </option>
                    ))}
                </select>

                <input
                  type="text"
                  value={unsortedSourceFilter}
                  onChange={(e) => setUnsortedSourceFilter(e.target.value)}
                  placeholder="source_id"
                  className="w-36 rounded-lg border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs text-slate-700 focus:border-slate-900 focus:outline-none"
                  aria-label="Фильтр по источнику"
                />

                {(unsortedStatusFilter !== 'pending' ||
                  unsortedReasonFilter ||
                  unsortedDateFilter ||
                  unsortedHallFilter ||
                  unsortedSourceFilter) && (
                  <button
                    type="button"
                    onClick={resetUnsortedFilters}
                    className="text-xs font-medium text-slate-600 underline hover:text-slate-900 whitespace-nowrap"
                  >
                    Сбросить
                  </button>
                )}
              </div>

              {unsortedItems.length === 0 ? (
                <div className="px-6 py-12 text-center text-xs text-slate-500">
                  {unsortedStatusFilter === 'pending' &&
                  !unsortedReasonFilter &&
                  !unsortedDateFilter &&
                  !unsortedHallFilter &&
                  !unsortedSourceFilter
                    ? 'В карантине _unsorted/ нет неразобранных объектов.'
                    : 'По выбранным фильтрам объекты не найдены.'}
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-medium text-slate-500">
                        <th className="py-3 pl-6 pr-3">Время</th>
                        <th className="py-3 px-3">Причина</th>
                        <th className="py-3 px-3">Объект S3 и атрибуты</th>
                        <th className="py-3 px-3">Статус</th>
                        <th className="py-3 pl-3 pr-6 text-right">Действия</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-xs">
                      {unsortedItems.map((item) => {
                        const canAssign = item.status === 'pending' && isAssignableAudioKey(item.s3_key);
                        return (
                          <tr key={item.id} className="hover:bg-slate-50/70 transition-colors">
                            <td className="py-3.5 pl-6 pr-3 align-top font-mono text-[11px] text-slate-700 tabular-nums whitespace-nowrap">
                              {formatDateTimeRu(item.created_at)}
                            </td>

                            <td className="py-3.5 px-3 align-top max-w-[260px]">
                              <div className="font-medium text-slate-900">
                                {getUnsortedReasonLabel(item.reason)}
                              </div>
                              <div className="mt-0.5 font-mono text-[11px] text-slate-400">
                                {item.reason}
                              </div>
                              {item.reason_details && (
                                <div className="mt-1 text-[11px] text-slate-500 leading-snug">
                                  {item.reason_details}
                                </div>
                              )}
                            </td>

                            <td className="py-3.5 px-3 align-top max-w-[340px]">
                              <div className="font-mono text-[11px] text-slate-800 break-all">
                                {item.s3_key}
                              </div>
                              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 tabular-nums">
                                <span>{formatBytesRu(item.size_bytes)}</span>
                                {(item.detected_hall_id || item.resolved_hall_id) && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span>
                                      зал:{' '}
                                      <span className="font-mono text-slate-700">
                                        {item.resolved_hall_id || item.detected_hall_id}
                                      </span>
                                    </span>
                                  </>
                                )}
                                {(item.detected_source_id || item.resolved_source_id) && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span>
                                      источник:{' '}
                                      <span className="font-mono text-slate-700">
                                        {item.resolved_source_id || item.detected_source_id}
                                      </span>
                                    </span>
                                  </>
                                )}
                              </div>
                              {item.reassigned_s3_key && (
                                <div className="mt-1 font-mono text-[11px] text-emerald-700 break-all">
                                  → {item.reassigned_s3_key}
                                </div>
                              )}
                            </td>

                            <td className="py-3.5 px-3 align-top whitespace-nowrap">
                              <span
                                className={
                                  item.status === 'pending'
                                    ? 'font-medium text-amber-700'
                                    : item.status === 'reassigned'
                                    ? 'font-medium text-emerald-700'
                                    : 'text-slate-400'
                                }
                              >
                                {UNSORTED_STATUS_LABELS[item.status] || item.status}
                              </span>
                              {item.resolved_at && (
                                <div className="mt-0.5 text-[11px] text-slate-400 tabular-nums">
                                  {formatDateTimeRu(item.resolved_at)}
                                </div>
                              )}
                            </td>

                            <td className="py-3.5 pl-3 pr-6 align-top text-right">
                              {item.status === 'pending' ? (
                                <div className="inline-flex items-center justify-end gap-1.5">
                                  {canAssign && (
                                    <button
                                      type="button"
                                      onClick={() => setAssigningItem(item)}
                                      disabled={busyAction}
                                      className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-emerald-700 whitespace-nowrap"
                                    >
                                      <FolderInput className="w-3.5 h-3.5" />
                                      Привязать
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => setDeleteUnsortedTarget(item)}
                                    disabled={busyAction}
                                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:border-red-200 hover:bg-red-50 hover:text-red-700 whitespace-nowrap"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                    Удалить
                                  </button>
                                </div>
                              ) : (
                                <span className="text-[11px] text-slate-400">Обработано</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* ─── ПОДВКЛАДКА 4: НАСТРОЙКИ ЗАЛЬНОГО МОДУЛЯ ─── */}
          {subTab === 'settings' && (
            <div className="space-y-6">
              <form
                onSubmit={handleSaveContractSettings}
                className="rounded-xl border border-slate-200 bg-white p-6 space-y-6"
              >
                <div className="border-b border-slate-100 pb-4">
                  <h4 className="text-sm font-semibold text-slate-900">
                    Параметры контракта приёма сегментов
                  </h4>
                  <p className="mt-1 text-xs text-slate-500">
                    Глобальные правила обработки входящих файлов в префиксе{' '}
                    <span className="font-mono text-slate-700">
                      {contractSettings?.inboxPrefix || 'hall-inbox/'}
                    </span>
                    . Все изменения записываются в журнал аудита.
                  </p>
                </div>

                {/* 1. Строгий режим контракта */}
                <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4 pb-6 border-b border-slate-100">
                  <div className="max-w-2xl">
                    <label
                      htmlFor="hall-strict-contract-toggle"
                      className="text-sm font-medium text-slate-900 cursor-pointer"
                    >
                      Строгий режим контракта (<span className="font-mono text-xs">hallStrictContractEnabled</span>)
                    </label>
                    <p className="mt-1 text-xs text-slate-600 leading-relaxed">
                      Определяет, как сервер поступает с файлами старого формата (
                      <span className="font-mono">_rx1</span>,{' '}
                      <span className="font-mono">_rx2</span>,{' '}
                      <span className="font-mono">_mix</span> и ключи без структуры{' '}
                      <span className="font-mono">&#123;hall_id&#125;/&#123;YYYYMMDD&#125;/&#123;source_id&#125;/</span>
                      ).
                    </p>
                    <div
                      className={`mt-2.5 rounded-lg border px-3.5 py-2.5 text-xs leading-relaxed ${
                        strictDraft
                          ? 'border-amber-200 bg-amber-50 text-amber-950'
                          : 'border-slate-200 bg-slate-50 text-slate-600'
                      }`}
                    >
                      {strictDraft ? (
                        <>
                          <span className="font-semibold">Последствия включения:</span> файлы
                          старого формата перестанут обрабатываться legacy-поллером и будут
                          переноситься в <span className="font-mono">_unsorted/</span> как
                          нарушения (<span className="font-mono">legacy_format_deprecated</span>).
                          Включайте только после перевода всех источников на новый контракт.
                        </>
                      ) : (
                        <>
                          <span className="font-semibold text-slate-800">Текущий режим (совместимый):</span>{' '}
                          старые файлы продолжают обрабатываться прежним поллером, а в{' '}
                          <span className="font-mono">_unsorted/</span> попадают только
                          нарушения нового контракта и чужеродные файлы.
                        </>
                      )}
                    </div>
                    {contractSettings?.hallStrictContractEnvForced && (
                      <p className="mt-2 text-[11px] font-medium text-amber-700">
                        Внимание: переменная окружения HALL_STRICT_CONTRACT_ENABLED=true принудительно включает строгий режим на сервере.
                      </p>
                    )}
                  </div>

                  <label className="inline-flex items-center gap-2.5 shrink-0 cursor-pointer pt-0.5">
                    <input
                      id="hall-strict-contract-toggle"
                      type="checkbox"
                      checked={strictDraft}
                      onChange={(e) => setStrictDraft(e.target.checked)}
                      disabled={savingSettings}
                      className="h-4 w-4 rounded border-slate-300 text-slate-900 focus:ring-slate-900"
                    />
                    <span className="text-xs font-medium text-slate-800 whitespace-nowrap">
                      {strictDraft ? 'Строгий режим включён' : 'Совместимый режим'}
                    </span>
                  </label>
                </div>

                {/* 2. Буфер ожидания пары (orphanGraceMs) */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 pb-6 border-b border-slate-100">
                  <div>
                    <label
                      htmlFor="hall-orphan-grace-sec"
                      className="block text-sm font-medium text-slate-900"
                    >
                      Буфер ожидания парного файла (секунд)
                    </label>
                    <div className="mt-2 flex items-center gap-2">
                      <input
                        id="hall-orphan-grace-sec"
                        type="number"
                        min={1}
                        max={3600}
                        value={graceSecDraft}
                        onChange={(e) => setGraceSecDraft(e.target.value)}
                        disabled={savingSettings}
                        className="w-32 rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs tabular-nums text-slate-900 focus:border-slate-900 focus:outline-none"
                        required
                      />
                      <span className="text-xs text-slate-500 font-mono tabular-nums">
                        = {(Number.parseInt(graceSecDraft, 10) || 0) * 1000} мс
                      </span>
                    </div>
                    <p className="mt-2 text-xs text-slate-500 leading-relaxed">
                      Время ожидания второго файла пары (<span className="font-mono">.wav</span> +{' '}
                      <span className="font-mono">.json</span>) перед переносом сироты в{' '}
                      <span className="font-mono">_unsorted/</span> (
                      <span className="font-mono">orphaned_audio</span> /{' '}
                      <span className="font-mono">orphaned_manifest</span>). Слишком короткое окно
                      может преждевременно отправлять файлы в карантин при нестабильном интернете.
                    </p>
                  </div>

                  {/* 3. Максимальный размер сегмента */}
                  <div>
                    <label
                      htmlFor="hall-max-segment-mb"
                      className="block text-sm font-medium text-slate-900"
                    >
                      Максимальный размер сегмента (МБ)
                    </label>
                    <div className="mt-2 flex items-center gap-2">
                      <input
                        id="hall-max-segment-mb"
                        type="number"
                        min={1}
                        max={200}
                        value={maxMbDraft}
                        onChange={(e) => setMaxMbDraft(e.target.value)}
                        disabled={savingSettings}
                        className="w-32 rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs tabular-nums text-slate-900 focus:border-slate-900 focus:outline-none"
                        required
                      />
                      <span className="text-xs text-slate-500">МБ (от 1 до 200)</span>
                    </div>
                    <p className="mt-2 text-xs text-slate-500 leading-relaxed">
                      Ограничивает размер одного аудиофайла на входе{' '}
                      <span className="font-mono">POST /api/hall/ingest</span>. Запросы больше
                      лимита отклоняются с HTTP 413 до записи в S3. Для 1-минутного WAV обычно
                      достаточно 15–50 МБ.
                    </p>
                  </div>
                </div>

                {/* 4. Детектор речи клиента (VAD) */}
                <div className="space-y-4 pb-6 border-b border-slate-100">
                  <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
                    <div className="max-w-2xl">
                      <label
                        htmlFor="hall-vad-enabled-toggle"
                        className="text-sm font-medium text-slate-900 cursor-pointer"
                      >
                        Детектор речи на мобильном клиенте (VAD)
                      </label>
                      <p className="mt-1 text-xs text-slate-600 leading-relaxed">
                        Отсекает пустые сегменты в тишине до попадания в офлайн-очередь. Клиенты
                        автоматически получают обновлённые пороги при проверке токена и очередном
                        heartbeat (переподключение не требуется).
                      </p>
                    </div>
                    <label className="inline-flex items-center gap-2.5 shrink-0 cursor-pointer pt-0.5">
                      <input
                        id="hall-vad-enabled-toggle"
                        type="checkbox"
                        checked={vadEnabledDraft}
                        onChange={(e) => setVadEnabledDraft(e.target.checked)}
                        disabled={savingSettings}
                        className="h-4 w-4 rounded border-slate-300 text-slate-900 focus:ring-slate-900"
                      />
                      <span className="text-xs font-medium text-slate-800 whitespace-nowrap">
                        {vadEnabledDraft ? 'VAD включён' : 'VAD выключен (таймер)'}
                      </span>
                    </label>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
                    <div>
                      <label htmlFor="hall-vad-min-rms" className="block text-xs font-medium text-slate-800">
                        Минимальный порог RMS
                      </label>
                      <div className="mt-1.5 flex items-center gap-2">
                        <input
                          id="hall-vad-min-rms"
                          type="number"
                          min={0.002}
                          max={0.25}
                          step={0.001}
                          value={vadMinRmsDraft}
                          onChange={(e) => setVadMinRmsDraft(e.target.value)}
                          disabled={savingSettings}
                          className="w-28 rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs tabular-nums text-slate-900 focus:border-slate-900 focus:outline-none"
                          required
                        />
                        <span className="text-[11px] font-mono text-slate-500 tabular-nums">
                          {Number.parseFloat(vadMinRmsDraft) > 0
                            ? `${(20 * Math.log10(Number.parseFloat(vadMinRmsDraft))).toFixed(1)} dBFS`
                            : '—'}
                        </span>
                      </div>
                      <p className="mt-1 text-[11px] text-slate-500">
                        Нижний порог речи (0.002–0.25, по умолчанию 0.008 для речи вполголоса).
                      </p>
                    </div>

                    <div>
                      <label htmlFor="hall-vad-margin-db" className="block text-xs font-medium text-slate-800">
                        Адаптивный запас над фоном (дБ)
                      </label>
                      <div className="mt-1.5 flex items-center gap-2">
                        <input
                          id="hall-vad-margin-db"
                          type="number"
                          min={3}
                          max={24}
                          step={0.5}
                          value={vadAdaptiveMarginDbDraft}
                          onChange={(e) => setVadAdaptiveMarginDbDraft(e.target.value)}
                          disabled={savingSettings}
                          className="w-28 rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs tabular-nums text-slate-900 focus:border-slate-900 focus:outline-none"
                          required
                        />
                        <span className="text-[11px] text-slate-500">дБ (3–24)</span>
                      </div>
                      <p className="mt-1 text-[11px] text-slate-500">
                        Превышение над квантильным уровнем шума зала (по умолчанию 6 дБ).
                      </p>
                    </div>

                    <div>
                      <label htmlFor="hall-vad-silence-stop" className="block text-xs font-medium text-slate-800">
                        Пауза закрытия сегмента (сек)
                      </label>
                      <div className="mt-1.5 flex items-center gap-2">
                        <input
                          id="hall-vad-silence-stop"
                          type="number"
                          min={2}
                          max={30}
                          step={0.5}
                          value={vadSilenceStopSecDraft}
                          onChange={(e) => setVadSilenceStopSecDraft(e.target.value)}
                          disabled={savingSettings}
                          className="w-28 rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs tabular-nums text-slate-900 focus:border-slate-900 focus:outline-none"
                          required
                        />
                        <span className="text-[11px] text-slate-500">сек (2–30)</span>
                      </div>
                      <p className="mt-1 text-[11px] text-slate-500">
                        Тишина после речи, закрывающая сегмент (по умолчанию 8 с).
                      </p>
                    </div>

                    <div>
                      <label htmlFor="hall-vad-min-segment" className="block text-xs font-medium text-slate-800">
                        Мин. длительность сегмента (сек)
                      </label>
                      <div className="mt-1.5 flex items-center gap-2">
                        <input
                          id="hall-vad-min-segment"
                          type="number"
                          min={0}
                          max={20}
                          step={0.5}
                          value={vadMinSegmentSecDraft}
                          onChange={(e) => setVadMinSegmentSecDraft(e.target.value)}
                          disabled={savingSettings}
                          className="w-28 rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs tabular-nums text-slate-900 focus:border-slate-900 focus:outline-none"
                          required
                        />
                        <span className="text-[11px] text-slate-500">сек (0–20)</span>
                      </div>
                      <p className="mt-1 text-[11px] text-slate-500">
                        Короткие фрагменты склеиваются с соседом или отсеиваются до очереди (6 с).
                      </p>
                    </div>

                    <div>
                      <label htmlFor="hall-vad-preroll-ms" className="block text-xs font-medium text-slate-800">
                        Пре-ролл до начала речи (мс)
                      </label>
                      <div className="mt-1.5 flex items-center gap-2">
                        <input
                          id="hall-vad-preroll-ms"
                          type="number"
                          min={500}
                          max={3000}
                          step={100}
                          value={vadPreRollMsDraft}
                          onChange={(e) => setVadPreRollMsDraft(e.target.value)}
                          disabled={savingSettings}
                          className="w-28 rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs tabular-nums text-slate-900 focus:border-slate-900 focus:outline-none"
                          required
                        />
                        <span className="text-[11px] text-slate-500">мс (500–3000)</span>
                      </div>
                      <p className="mt-1 text-[11px] text-slate-500">
                        Кольцевой буфер до детекции речи, чтобы не срезать начало фразы.
                      </p>
                    </div>

                    <div>
                      <label htmlFor="hall-vad-max-segment" className="block text-xs font-medium text-slate-800">
                        Макс. длина сегмента речи (сек)
                      </label>
                      <div className="mt-1.5 flex items-center gap-2">
                        <input
                          id="hall-vad-max-segment"
                          type="number"
                          min={15}
                          max={60}
                          step={1}
                          value={vadMaxSegmentSecDraft}
                          onChange={(e) => setVadMaxSegmentSecDraft(e.target.value)}
                          disabled={savingSettings}
                          className="w-28 rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs tabular-nums text-slate-900 focus:border-slate-900 focus:outline-none"
                          required
                        />
                        <span className="text-[11px] text-slate-500">сек (15–60)</span>
                      </div>
                      <p className="mt-1 text-[11px] text-slate-500">
                        Верхний предел принудительной нарезки при длинной речи (60 с).
                      </p>
                    </div>
                  </div>
                </div>

                {/* 5. Серверная склейка диалоговых окон перед ASR */}
                <div className="space-y-4 pb-6 border-b border-slate-100">
                  <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
                    <div className="max-w-2xl">
                      <label
                        htmlFor="hall-dialogue-window-toggle"
                        className="text-sm font-medium text-slate-900 cursor-pointer"
                      >
                        Склейка диалоговых окон перед ASR и анализом
                      </label>
                      <p className="mt-1 text-xs text-slate-600 leading-relaxed">
                        Объединяет подряд идущие речевые сегменты одного источника в единое
                        диалоговое окно перед расшифровкой и оценкой, сохраняя контекст разговора.
                        Изолированные короткие фрагменты без соседей не тратят вызовы ASR/GigaChat;
                        исходные сегменты по-прежнему шифруются и хранятся в S3-архиве (152-ФЗ).
                      </p>
                    </div>
                    <label className="inline-flex items-center gap-2.5 shrink-0 cursor-pointer pt-0.5">
                      <input
                        id="hall-dialogue-window-toggle"
                        type="checkbox"
                        checked={dialogueWindowEnabledDraft}
                        onChange={(e) => setDialogueWindowEnabledDraft(e.target.checked)}
                        disabled={savingSettings}
                        className="h-4 w-4 rounded border-slate-300 text-slate-900 focus:ring-slate-900"
                      />
                      <span className="text-xs font-medium text-slate-800 whitespace-nowrap">
                        {dialogueWindowEnabledDraft ? 'Склейка включена' : 'Посегментный режим'}
                      </span>
                    </label>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
                    <div>
                      <label htmlFor="hall-window-max-min" className="block text-xs font-medium text-slate-800">
                        Макс. длительность окна (мин)
                      </label>
                      <div className="mt-1.5 flex items-center gap-2">
                        <input
                          id="hall-window-max-min"
                          type="number"
                          min={2}
                          max={30}
                          step={1}
                          value={dialogueWindowMaxMinDraft}
                          onChange={(e) => setDialogueWindowMaxMinDraft(e.target.value)}
                          disabled={savingSettings}
                          className="w-28 rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs tabular-nums text-slate-900 focus:border-slate-900 focus:outline-none"
                          required
                        />
                        <span className="text-[11px] text-slate-500">мин (2–30)</span>
                      </div>
                      <p className="mt-1 text-[11px] text-slate-500">
                        Верхний предел диалогового окна (рекомендуется 5–15 мин).
                      </p>
                    </div>

                    <div>
                      <label htmlFor="hall-window-gap-sec" className="block text-xs font-medium text-slate-800">
                        Разрыв окна по тишине (сек)
                      </label>
                      <div className="mt-1.5 flex items-center gap-2">
                        <input
                          id="hall-window-gap-sec"
                          type="number"
                          min={60}
                          max={1800}
                          step={5}
                          value={dialogueGapSplitSecDraft}
                          onChange={(e) => setDialogueGapSplitSecDraft(e.target.value)}
                          disabled={savingSettings}
                          className="w-28 rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs tabular-nums text-slate-900 focus:border-slate-900 focus:outline-none"
                          required
                        />
                        <span className="text-[11px] text-slate-500">сек (60–1800)</span>
                      </div>
                      <p className="mt-1 text-[11px] text-slate-500">
                        Большая пауза тишины, закрывающая диалог (по умолчанию 120 с).
                      </p>
                    </div>

                    <div>
                      <label htmlFor="hall-window-min-sec" className="block text-xs font-medium text-slate-800">
                        Мин. окно для ASR/GigaChat (сек)
                      </label>
                      <div className="mt-1.5 flex items-center gap-2">
                        <input
                          id="hall-window-min-sec"
                          type="number"
                          min={0}
                          max={60}
                          step={1}
                          value={dialogueMinWindowSecDraft}
                          onChange={(e) => setDialogueMinWindowSecDraft(e.target.value)}
                          disabled={savingSettings}
                          className="w-28 rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs tabular-nums text-slate-900 focus:border-slate-900 focus:outline-none"
                          required
                        />
                        <span className="text-[11px] text-slate-500">сек (0–60)</span>
                      </div>
                      <p className="mt-1 text-[11px] text-slate-500">
                        Изолированные окна короче порога не отправляются в ASR/GigaChat (10 с).
                      </p>
                    </div>

                    <div>
                      <label htmlFor="hall-window-max-chars" className="block text-xs font-medium text-slate-800">
                        Лимит текста на окно (символов)
                      </label>
                      <div className="mt-1.5 flex items-center gap-2">
                        <input
                          id="hall-window-max-chars"
                          type="number"
                          min={2000}
                          max={100000}
                          step={500}
                          value={dialogueWindowMaxCharsDraft}
                          onChange={(e) => setDialogueWindowMaxCharsDraft(e.target.value)}
                          disabled={savingSettings}
                          className="w-32 rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs tabular-nums text-slate-900 focus:border-slate-900 focus:outline-none"
                          required
                        />
                        <span className="text-[11px] text-slate-500">симв.</span>
                      </div>
                      <p className="mt-1 text-[11px] text-slate-500">
                        Расчётный предел объёма диалога (от 2 000 до 100 000).
                      </p>
                    </div>
                  </div>
                </div>

                {/* 6. Версионирование S3 и серверная очистка неактуальных версий */}
                <div className="space-y-4 pb-6 border-b border-slate-100">
                  <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
                    <div className="max-w-2xl">
                      <label
                        htmlFor="hall-s3-version-cleanup-toggle"
                        className="text-sm font-medium text-slate-900 cursor-pointer"
                      >
                        Хранилище S3: версионирование бакета и очистка старых версий
                      </label>
                      <p className="mt-1 text-xs text-slate-600 leading-relaxed">
                        Управляет политикой версионирования бакета при старте сервера (по умолчанию{' '}
                        <span className="font-mono text-slate-800">preserve</span> — ручные настройки в
                        консоли S3 не перезаписываются деплоем) и периодически удаляет неактуальные
                        версии (<span className="font-mono">IsLatest=false</span>) и{' '}
                        <span className="font-mono">delete markers</span> через S3 API. Актуальные
                        версии и зашифрованные аудиоархивы 152-ФЗ никогда не затрагиваются.
                      </p>
                    </div>
                    <label className="inline-flex items-center gap-2.5 shrink-0 cursor-pointer pt-0.5">
                      <input
                        id="hall-s3-version-cleanup-toggle"
                        type="checkbox"
                        checked={s3VersionCleanupEnabledDraft}
                        onChange={(e) => setS3VersionCleanupEnabledDraft(e.target.checked)}
                        disabled={savingSettings}
                        className="h-4 w-4 rounded border-slate-300 text-slate-900 focus:ring-slate-900"
                      />
                      <span className="text-xs font-medium text-slate-800 whitespace-nowrap">
                        {s3VersionCleanupEnabledDraft ? 'Автоочистка включена' : 'Автоочистка выключена'}
                      </span>
                    </label>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
                    <div>
                      <label htmlFor="hall-s3-versioning-mode" className="block text-xs font-medium text-slate-800">
                        Политика версионирования при деплое
                      </label>
                      <select
                        id="hall-s3-versioning-mode"
                        value={s3VersioningModeDraft}
                        onChange={(e) => setS3VersioningModeDraft(e.target.value as HallS3VersioningMode)}
                        disabled={savingSettings || Boolean(contractSettings?.hallS3VersioningModeEnvForced)}
                        className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-slate-900 focus:outline-none disabled:bg-slate-50 disabled:text-slate-500"
                      >
                        <option value="preserve">Не изменять (preserve — как в консоли S3)</option>
                        <option value="suspended">Приостановить (suspended — без новых версий)</option>
                        <option value="enabled">Включено (enabled — вместе с очисткой)</option>
                      </select>
                      <p className="mt-1 text-[11px] text-slate-500">
                        Единый источник конфигурации: ручные действия в консоли Timeweb больше не перетираются.
                      </p>
                      {contractSettings?.hallS3VersioningModeEnvForced && (
                        <p className="mt-1 text-[11px] font-medium text-amber-700">
                          Зафиксировано переменной окружения S3_BUCKET_VERSIONING_MODE.
                        </p>
                      )}
                    </div>

                    <div>
                      <label htmlFor="hall-s3-retention-hours" className="block text-xs font-medium text-slate-800">
                        Порог удаления неактуальных версий (часов)
                      </label>
                      <div className="mt-1.5 flex items-center gap-2">
                        <input
                          id="hall-s3-retention-hours"
                          type="number"
                          min={0}
                          max={720}
                          step={1}
                          value={s3VersionRetentionHoursDraft}
                          onChange={(e) => setS3VersionRetentionHoursDraft(e.target.value)}
                          disabled={savingSettings}
                          className="w-28 rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs tabular-nums text-slate-900 focus:border-slate-900 focus:outline-none"
                          required
                        />
                        <span className="text-[11px] text-slate-500">ч (0–720)</span>
                      </div>
                      <p className="mt-1 text-[11px] text-slate-500">
                        Версии старше порога удаляются (по умолчанию 24 ч; 0 ч — удалить все неактуальные сразу).
                      </p>
                    </div>

                    <div>
                      <label htmlFor="hall-s3-interval-hours" className="block text-xs font-medium text-slate-800">
                        Интервал фоновой очистки (часов)
                      </label>
                      <div className="mt-1.5 flex items-center gap-2">
                        <input
                          id="hall-s3-interval-hours"
                          type="number"
                          min={1}
                          max={24}
                          step={1}
                          value={s3VersionCleanupIntervalHoursDraft}
                          onChange={(e) => setS3VersionCleanupIntervalHoursDraft(e.target.value)}
                          disabled={savingSettings}
                          className="w-28 rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs tabular-nums text-slate-900 focus:border-slate-900 focus:outline-none"
                          required
                        />
                        <span className="text-[11px] text-slate-500">ч (1–24)</span>
                      </div>
                      <p className="mt-1 text-[11px] text-slate-500">
                        Периодичность запуска планировщика (по умолчанию каждые 6 ч). Lifecycle-правило на 1 день в S3 рекомендуется оставить как страховку.
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3">
                    <div className="text-xs text-slate-600 space-y-0.5 tabular-nums">
                      {contractSettings?.hallS3VersionCleanupLastRun ? (
                        <>
                          <div>
                            <span className="font-medium text-slate-800">Последняя очистка версий S3:</span>{' '}
                            {formatDateTimeRu(contractSettings.hallS3VersionCleanupLastRun.ranAt)}
                            {contractSettings.hallS3VersionCleanupLastRun.versioningStatus && (
                              <>
                                {' · '}бакет:{' '}
                                <span className="font-mono text-slate-800">
                                  {contractSettings.hallS3VersionCleanupLastRun.versioningStatus}
                                </span>
                              </>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-500">
                            Удалено версий:{' '}
                            <span className="font-mono text-slate-700">
                              {contractSettings.hallS3VersionCleanupLastRun.deletedVersions}
                            </span>
                            {' · '}delete markers:{' '}
                            <span className="font-mono text-slate-700">
                              {contractSettings.hallS3VersionCleanupLastRun.deletedMarkers}
                            </span>
                            {' · '}освобождено:{' '}
                            <span className="font-mono text-slate-700">
                              {formatBytesRu(contractSettings.hallS3VersionCleanupLastRun.freedBytes)}
                            </span>
                            {' · '}актуальных сохранено:{' '}
                            <span className="font-mono text-slate-700">
                              {contractSettings.hallS3VersionCleanupLastRun.skippedCurrentVersions}
                            </span>
                          </div>
                          {contractSettings.hallS3VersionCleanupLastRun.error && (
                            <div className="text-[11px] text-red-700">
                              Предупреждение: {contractSettings.hallS3VersionCleanupLastRun.error}
                            </div>
                          )}
                        </>
                      ) : (
                        <div>
                          Фоновая очистка неактуальных версий ещё не запускалась. Можно запустить вручную прямо сейчас.
                        </div>
                      )}
                    </div>

                    <button
                      type="button"
                      id="hall-s3-version-cleanup-now-btn"
                      onClick={() => void handleRunS3VersionCleanupNow()}
                      disabled={runningS3VersionCleanup || savingSettings}
                      className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      {runningS3VersionCleanup ? 'Очистка версий...' : 'Очистить старые версии сейчас'}
                    </button>
                  </div>
                </div>

                {/* Кнопка сохранения + техническая сводка */}
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                  <div className="text-xs text-slate-500 tabular-nums">
                    Окно сводок сегментов в базе:{' '}
                    <span className="font-mono text-slate-700">{recentSegmentsCount}</span> / 500
                    {' · '}Записей дневной статистики:{' '}
                    <span className="font-mono text-slate-700">{dailyStats.length}</span>
                  </div>

                  <button
                    type="submit"
                    disabled={savingSettings || !hasSettingsChanges}
                    className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 transition-colors whitespace-nowrap disabled:opacity-50"
                  >
                    {savingSettings ? 'Сохранение...' : 'Сохранить настройки'}
                  </button>
                </div>
              </form>

              {/* Дневные агрегаты по (hall_id, date_ymd) */}
              {dailyStats.length > 0 && (
                <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
                  <div className="px-6 py-4 border-b border-slate-200">
                    <h4 className="text-sm font-semibold text-slate-900">
                      Дневная статистика приёма по залам
                    </h4>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Агрегация сохраняется независимо от 500-элементного скользящего окна сегментов.
                    </p>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-medium text-slate-500">
                          <th className="py-2.5 pl-6 pr-3">Дата</th>
                          <th className="py-2.5 px-3">Зал</th>
                          <th className="py-2.5 px-3 text-right">Сегментов</th>
                          <th className="py-2.5 px-3 text-right">Обработано</th>
                          <th className="py-2.5 px-3 text-right">В _unsorted</th>
                          <th className="py-2.5 px-3 text-right">Ошибок</th>
                          <th className="py-2.5 pl-3 pr-6 text-right">Объём</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 text-xs tabular-nums">
                        {dailyStats.slice(0, 20).map((row) => (
                          <tr key={`${row.date_ymd}-${row.hall_id}`} className="hover:bg-slate-50/70">
                            <td className="py-2.5 pl-6 pr-3 font-mono text-slate-700">{row.date_ymd}</td>
                            <td className="py-2.5 px-3 font-mono text-slate-900">{row.hall_id}</td>
                            <td className="py-2.5 px-3 text-right font-mono">{row.segments_count}</td>
                            <td className="py-2.5 px-3 text-right font-mono text-emerald-700">
                              {row.processed_count}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono text-amber-700">
                              {row.unsorted_count}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono text-red-700">
                              {row.failed_count}
                            </td>
                            <td className="py-2.5 pl-3 pr-6 text-right font-mono text-slate-600">
                              {formatBytesRu(row.total_size_bytes)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      )}

      {/* ─── МОДАЛЬНЫЕ ОКНА ─── */}

      {/* Инструкция «Как подключить» и генерация конфига/скрипта тонкого клиента */}
      <ConnectSourceModal
        open={connectModalOpen}
        halls={halls}
        sources={liveSources}
        initialHallId={connectInitialHallId}
        initialSourceId={connectInitialSourceId}
        maxSegmentMb={contractSettings?.hallIngestMaxSegmentMb ?? 50}
        onRequestRotateToken={(hall) => setRotateTarget(hall)}
        onClose={() => {
          setConnectModalOpen(false);
          setConnectInitialHallId(undefined);
          setConnectInitialSourceId(undefined);
        }}
      />

      {/* Одноразовый показ plain-токена (очищается из состояния при закрытии) */}
      <OneTimeTokenModal
        payload={oneTimeToken}
        onClose={() => setOneTimeToken(null)}
      />

      {/* Создание / редактирование зала */}
      <HallFormModal
        open={hallFormOpen}
        editingHall={editingHall}
        busy={busyAction}
        onSubmit={handleSaveHall}
        onClose={() => {
          setHallFormOpen(false);
          setEditingHall(null);
        }}
      />

      {/* Создание / редактирование источника */}
      <SourceFormModal
        open={sourceFormOpen}
        halls={halls}
        editingSource={editingSource}
        defaultHallId={defaultSourceHallId}
        busy={busyAction}
        onSubmit={handleSaveSource}
        onClose={() => {
          setSourceFormOpen(false);
          setEditingSource(null);
          setDefaultSourceHallId(undefined);
        }}
      />

      {/* Переназначение объекта _unsorted */}
      <AssignUnsortedModal
        item={assigningItem}
        halls={halls}
        busy={busyAction}
        onSubmit={handleAssignUnsorted}
        onClose={() => setAssigningItem(null)}
      />

      {/* Подтверждение перегенерации токена */}
      <ConfirmActionModal
        open={Boolean(rotateTarget)}
        title={`Перегенерировать токен для «${rotateTarget?.name || ''}»?`}
        description={`После перегенерации текущий токен зала ${rotateTarget?.id || ''} (маска: ${
          rotateTarget?.ingest_token_hint || '—'
        }) немедленно перестанет действовать.`}
        warning="Новый токен будет показан один раз. Все устройства этого зала потребуется обновить новым токеном."
        confirmLabel="Перегенерировать токен"
        confirmTone="warning"
        requireCheckboxLabel="Подтверждаю перегенерацию токена и понимаю, что старый токен будет отозван"
        busy={busyAction}
        onConfirm={handleConfirmRotateToken}
        onCancel={() => setRotateTarget(null)}
      />

      {/* Подтверждение удаления зала */}
      <ConfirmActionModal
        open={Boolean(deleteHallTarget)}
        title={`Удалить зал «${deleteHallTarget?.name || ''}»?`}
        description={
          deleteHallTarget &&
          liveSources.filter((s) => s.hall_id === deleteHallTarget.id).length > 0
            ? `К залу ${deleteHallTarget.id} привязано источников: ${
                liveSources.filter((s) => s.hall_id === deleteHallTarget.id).length
              }. Удаление будет отклонено сервером — сначала перенесите источники в другой зал или удалите их.`
            : `Зал ${deleteHallTarget?.id || ''} будет удалён из реестра.`
        }
        warning="Физические S3-файлы и ранее обработанные записи этого зала не удаляются."
        confirmLabel="Удалить зал"
        confirmTone="danger"
        requireCheckboxLabel="Подтверждаю удаление зала из реестра"
        busy={busyAction}
        onConfirm={handleConfirmDeleteHall}
        onCancel={() => setDeleteHallTarget(null)}
      />

      {/* Подтверждение удаления источника */}
      <ConfirmActionModal
        open={Boolean(deleteSourceTarget)}
        title={`Удалить источник «${deleteSourceTarget?.name || ''}»?`}
        description={`Источник ${deleteSourceTarget?.id || ''} будет удалён из зала ${
          deleteSourceTarget?.hall_id || ''
        }.`}
        warning="Ранее загруженные записи сохранятся. Если для зала включена саморегистрация, устройство сможет зарегистрироваться повторно при следующем подключении."
        confirmLabel="Удалить источник"
        confirmTone="danger"
        busy={busyAction}
        onConfirm={handleConfirmDeleteSource}
        onCancel={() => setDeleteSourceTarget(null)}
      />

      {/* Подтверждение удаления объекта из _unsorted */}
      <ConfirmActionModal
        open={Boolean(deleteUnsortedTarget)}
        title="Удалить объект из карантина _unsorted/?"
        description={`Файл ${deleteUnsortedTarget?.s3_key || ''} будет удалён из S3-карантина, а запись отмечена как удалённая.`}
        warning="Действие необратимо для объекта в _unsorted/. Телефонные записи и обработанные архивы не затрагиваются."
        confirmLabel="Удалить объект"
        confirmTone="danger"
        busy={busyAction}
        onConfirm={handleConfirmDeleteUnsorted}
        onCancel={() => setDeleteUnsortedTarget(null)}
      />
    </div>
  );
}
