/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export type ModelType = 'GigaChat:Lite' | 'GigaChat:Pro' | 'GigaChat:Max' | 'GigaChat:Ultra' | 'yandexgpt';

export type GigaChatModel = 'GigaChat:Lite' | 'GigaChat:Pro' | 'GigaChat:Max' | 'GigaChat:Ultra';

export type SttProvider = 'yandex_speechkit' | 'tbank_voicekit' | 'gigaam_v3';

export type GigaamModelVariant =
  | 'GigaChat/GigaASR'
  | 'GigaChat/SaluteSpeech'
  | 'openai/whisper-large-v3'
  | 'sber/GigaASR'
  | 'e2e_rnnt'
  | 'e2e_ctc'
  | 'rnnt'
  | 'ctc'
  | (string & {});

export type AsrFailReason =
  | 'service_unavailable'
  | 'model_not_found'
  | 'rate_limit'
  | 'auth_error'
  | 'timeout_or_network'
  | 'server_error'
  | 'bad_request'
  | 'empty_audio'
  | 'unknown';

export type AsrCatalogVerdict =
  | 'model_present_endpoint_issue'
  | 'model_missing_catalog_issue'
  | 'catalog_probe_failed';

export type AudioSourceType = 'phone' | 'hall';

export type HallAudioSource = 'dictaphone' | 'petlichka' | 'pc_recorder';

export interface HallPairTrackMeta {
  rxChannel: 'rx1' | 'rx2';
  deviceId: 'pc-rx1' | 'pc-rx2';
  filename: string;
  mimeType: string;
  sha256: string;
  fileSizeBytes: number;
  durationSeconds: number;
  segmentCount: number;
  sourceS3Key?: string;
  archiveS3Key?: string;
  cacheCallId: string;
  receivedAt: string;
}

export interface HallCoverageGapInterval {
  startSec: number;
  endSec: number;
  durationSec: number;
  startTimecode: string;
  endTimecode: string;
  channel: 'overall' | 'manager' | 'guest';
  label: string; // 'пауза покрытия'
  reason: string;
}

export interface HallChannelCoverageMetrics {
  channel: 'manager' | 'guest';
  label: 'Менеджер' | 'Гость';
  utteranceCount: number;
  expectedDurationSeconds: number;
  coveredSeconds: number;
  totalGapSeconds: number;
  coverageRatio: number; // 0..1
  coveragePct: number; // 0..100
  gapRatio: number; // 0..1
  pauses: HallCoverageGapInterval[];
  hasPauses: boolean;
  incompleteChannelCoverage: boolean;
}

export interface HallAudioCoverageReport {
  expectedDurationSeconds: number;
  coveredSeconds: number;
  totalGapSeconds: number;
  coverageRatio: number; // 0..1
  coveragePct: number; // 0..100
  gapRatio: number; // 0..1
  gapThresholdMinutes: number;
  incompleteThresholdRatio: number; // 0.30
  incompleteShiftCoverage: boolean;
  incompleteLabel?: string; // 'неполное покрытие смены'
  pauses: HallCoverageGapInterval[];
  hasAnyPauses: boolean;
  perChannelMonitored: boolean;
  roleSource?: 'channels' | 'diarization' | 'device' | 'mixed';
  channels?: {
    manager: HallChannelCoverageMetrics;
    guest: HallChannelCoverageMetrics;
  };
  managerOnlyPauseDetected?: boolean;
  utteranceCount: number;
  hasTimedUtterances: boolean;
}

export type HallConsultationClass = 'H-A' | 'H-B' | 'H-C' | 'H-D';

export type HallRoleConfidence = 'high' | 'medium' | 'low';

export type HallConsultationCriterionId = 'K1' | 'K2' | 'K3' | 'K4' | 'K5' | 'K6' | 'K7' | 'K8';

export interface HallConsultationSummaryParams {
  service_interest: string;
  consultation_outcome: string;
  objections: string;
  personal_details: string;
  manager_promises: string;
  mentioned_services_prices: string;
  offered_upsells: string;
  guest_mood: string;
}

export interface HallConsultationCriterion {
  id: HallConsultationCriterionId;
  name?: string;
  applicable: boolean;
  score: number | null;
  quote: string;
  comment: string;
  requires_verification?: boolean;
}

export interface HallConsultationMistake {
  title: string;
  quote: string;
  fix: string;
}

export interface HallConsultationData {
  hall_class: HallConsultationClass;
  role_confidence: HallRoleConfidence;
  manager_name: string;
  status_label?: string;
  summary: HallConsultationSummaryParams;
  short_summary: string;
  criteria: HallConsultationCriterion[];
  overall_score: number | null;
  auditor_verdict: string;
  mistakes: HallConsultationMistake[];
  next_steps: string[];
}

export interface HallRecorderKeyConfig {
  keyId: string;
  secretHash: string;
  secretSalt: string;
  prefix: string;
  permissions: ['s3:PutObject'];
  enabled: boolean;
  hallId?: string;
  deviceId?: string;
  defaultHallSource?: HallAudioSource;
  createdAt: string;
  rotatedAt?: string;
  lastUsedAt?: string;
  uploadCount?: number;
}

export type HallSourceKind =
  | 'pc_ffmpeg'
  | 'android'
  | 'ios'
  | 'radio_rx'
  | 'dictaphone'
  | 'legacy'
  | 'other';

export type HallSegmentStatus =
  | 'received'
  | 'normalizing'
  | 'normalized'
  | 'queued'
  | 'processed'
  | 'skipped_short'
  | 'duplicate'
  | 'unsorted'
  | 'failed';

export type HallUnsortedStatus = 'pending' | 'reassigned' | 'ignored' | 'deleted';

export interface HallRecord {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  /** Порог предупреждения «источник молчит дольше N минут» для heartbeat-мониторинга */
  heartbeat_timeout_minutes: number;
  /** Разрешать саморегистрацию новых источников по токену подключения этого зала */
  auto_register_sources: boolean;
  /** Криптохэш токена подключения зала (plain-токен в базе не хранится) */
  ingest_token_hash: string;
  ingest_token_salt: string;
  ingest_token_hint?: string;
  ingest_token_updated_at?: string;
  is_seeded?: boolean;
  created_at: string;
  updated_at: string;
}

export interface HallSourceRecord {
  id: string;
  hall_id: string;
  name: string;
  kind: HallSourceKind;
  hall_source?: HallAudioSource;
  enabled: boolean;
  self_registered?: boolean;
  /** Heartbeat: время последнего обращения или сегмента от источника (ISO) */
  last_seen_at?: string | null;
  last_segment_at?: string | null;
  last_segment_key?: string | null;
  total_segments?: number;
  device_meta?: Record<string, string>;
  /** Нормализованные метрики источника (единая схема ingest с полем source) */
  metrics?: import('./services/hallSourceMetrics.js').HallNormalizedSourceMetrics;
  created_at: string;
  updated_at: string;
}

/**
 * Лёгкая сводка последнего сегмента в сторе (источник истины по сегментам — сам S3 ключ и manifest.json).
 */
export interface HallSegmentSummary {
  id: string;
  hall_id: string;
  source_id: string;
  date_ymd: string;
  s3_audio_key: string;
  s3_manifest_key?: string;
  processing_s3_key?: string;
  started_at: string;
  duration_sec?: number | null;
  size_bytes?: number | null;
  sha256?: string | null;
  status: HallSegmentStatus;
  normalized?: boolean;
  call_id?: string | null;
  archive_s3_key?: string | null;
  error?: string | null;
  received_at: string;
}

export interface HallPendingWindowSegment {
  segment_id: string;
  hall_id: string;
  source_id: string;
  hall_source: HallAudioSource;
  source_kind: HallSourceKind;
  s3_audio_key: string;
  processing_s3_key: string;
  archive_s3_key: string;
  archive_encrypted: boolean;
  filename: string;
  started_at: string;
  ended_at: string;
  duration_sec: number;
  started_at_local?: string;
  started_at_timezone?: string;
  started_at_offset?: string;
  sha256: string;
  size_bytes: number;
  received_at: string;
}

export interface HallPendingDialogueWindow {
  window_id: string;
  hall_id: string;
  source_id: string;
  hall_source: HallAudioSource;
  source_kind: HallSourceKind;
  first_started_at: string;
  last_ended_at: string;
  last_received_at: string;
  total_speech_sec: number;
  segments: HallPendingWindowSegment[];
}

export interface HallUnsortedRecord {
  id: string;
  s3_key: string;
  original_s3_key?: string;
  reason: string;
  reason_details?: string;
  detected_hall_id?: string | null;
  detected_source_id?: string | null;
  size_bytes?: number | null;
  sha256?: string | null;
  status: HallUnsortedStatus;
  resolved_hall_id?: string | null;
  resolved_source_id?: string | null;
  reassigned_s3_key?: string | null;
  resolved_at?: string | null;
  resolved_by?: string | null;
  created_at: string;
  updated_at: string;
}

export interface HallSegmentManifest {
  schema_version: string;
  hall_id: string;
  source_id: string;
  started_at: string;
  duration_sec: number;
  sample_rate?: number;
  channels?: number;
  format?: 'wav' | string;
  sha256?: string;
  size_bytes?: number;
  source_kind?: HallSourceKind;
  normalized?: boolean;
  client_meta?: Record<string, string>;
  created_at?: string;
}

export interface HallDailyStatsRecord {
  hall_id: string;
  date_ymd: string; // YYYYMMDD
  segments_count: number;
  processed_count: number;
  duplicate_count: number;
  failed_count: number;
  unsorted_count: number;
  total_duration_sec: number;
  total_size_bytes: number;
  first_segment_at?: string | null;
  last_segment_at?: string | null;
  updated_at: string;
}

export type UserRole = 'admin' | 'manager' | 'operator' | 'viewer';

export interface User {
  id: string;
  username: string;
  name: string;
  role: UserRole;
  passwordHash: string;
  salt: string;
  createdAt: string;
  updatedAt?: string;
  lastLoginAt?: string;
  isActive: boolean;
  notes?: string;
  salon_id?: string;
}

export interface AuthSession {
  token: string;
  user: {
    id: string;
    username: string;
    name: string;
    role: UserRole;
    salon_id: string;
  };
  createdAt: number;
  expiresAt: number;
  lastActivity?: number;
}

export interface SystemCredentials {
  gigachatAuthKey?: string;
  gigachatModel?: GigaChatModel;
  gigachatScope?: string;
  yandexApiKey?: string;
  yandexFolderId?: string;
  yandexServiceAccountId?: string;
  yandexServiceAccountKeyFile?: string;
  yandexServiceAccountKeyJson?: string;

  // Выбор модели транскрибации речи (STT)
  transcriptionModel?: SttProvider;

  // T-Bank VoiceKit (Тинькофф Облако STT)
  tbankApiKey?: string;
  tbankSecretKey?: string;

  // GigaAM v3 (SaluteDevices / Sber ASR HTTP Inference) / Cloud.ru GigaASR
  gigaamApiUrl?: string;
  gigaamApiKey?: string;
  gigaamVariant?: GigaamModelVariant;
  asrModelFallback?: string;

  // Yandex Object Storage (для аудиозаписей SpeechKit >= 1MB)
  yandexStorageBucket?: string;
  yandexStorageAccessKey?: string;
  yandexStorageSecretKey?: string;
  yandexStorageEndpoint?: string;
  yandexStorageRegion?: string;

  // S3 Timeweb / Внешнее хранилище (для резервной копии базы данных 152-ФЗ)
  s3Endpoint?: string;
  s3AccessKey?: string;
  s3SecretKey?: string;
  s3BucketName?: string;
  s3KeyPrefix?: string;
  s3Region?: string;

  // Зал: отдельный write-only S3-ключ для загрузки рекордером только в hall-inbox/ (152-ФЗ)
  hallS3UploadKeyId?: string;
  hallS3UploadSecretKey?: string;
  hallInboxPrefix?: string;

  storeEncryptionKey?: string;
  salonName?: string;
  megafonToken?: string;
  megafonApiVersion?: MegafonApiVersion;
  megafonApiUrl?: string;
  megafonReportId?: number;
  megafonRestDomain?: string;
  megafonRestToken?: string;
  megafonCrmToken?: string;
  megafonLkLogin?: string;
  megafonLkPassword?: string;
  vkToken?: string;
  vkChatId?: string;
  yclientsLogin?: string;
  yclientsPassword?: string;
  yclientsUserToken?: string;
  yclientsPartnerToken?: string;
  yclientsSalonId?: string;
  adminPasswordHash?: string;
  adminPasswordSalt?: string;
  customSystemPrompt?: string;
}

export interface StructuredCallSummary {
  call_purpose: string; // 1. Цель обращения
  requested_service: string; // 2. Какую услугу хотел получить гость
  offered_master: string; // 3. Какого мастера предложил менеджер
  offered_price: string; // 4. Какую стоимость озвучили
  offered_date_time: string; // 5. Какие даты и время предложили
  booking_status_text: string; // 6. Состоялась ли запись
  unbooked_reason: string; // 7. Если запись не состоялась — по какой причине
  manager_next_steps: string[]; // 8. Какие дальнейшие действия необходимо выполнить менеджеру
}

export type VerifierVerdict = 'confirmed' | 'contradicts' | 'unconfirmed';

export interface VerifierField {
  field: string;
  draft_value: string;
  verdict: VerifierVerdict;
  quote: string | null;
  corrected_value: string | null;
  hallucinated_quote?: boolean;
  rejected_quote?: string | null;
  suspected_false_positive?: boolean;
}

export interface CriteriaVerificationItem {
  id: string;
  verdict: VerifierVerdict;
  quote: string | null;
  hallucinated_quote?: boolean;
  rejected_quote?: string | null;
  suspected_false_positive?: boolean;
}

export interface CallVerificationReport {
  summary_verdict: 'ок' | 'есть противоречия' | string;
  fields: VerifierField[];
  flags: string[];
  criteria_flags?: string[];
  criteria_items?: CriteriaVerificationItem[];
  hallucinated_quotes_caught?: number;
  suspected_false_positives?: string[];
  verified_at?: string;
}

export interface CallEvaluationCriterion {
  id: string; // e.g. 'greeting_intro', 'needs_identification', ...
  name: string; // e.g. 'Приветствие и представление'
  score: number | null; // 0-10 или null если не применим
  is_applicable: boolean; // применим ли критерий к конкретному звонку
  explanation: string; // краткое объяснение оценки
  evidence_quote?: string | null; // точная цитата-обоснование из стенограммы
  requires_verification?: boolean; // помечено верификатором как требующее проверки
}

export interface CallEvaluation {
  overall_score: number | null; // Средний балл (0-10) строго по применимым критериям
  max_score: number; // 10
  applicable_count: number; // Количество применимых критериев
  total_criteria_count: number; // 10
  criteria: CallEvaluationCriterion[];
  summary_verdict?: string; // Краткий вердикт по итогам оценки
}

export interface KeyFacts {
  is_dispute: boolean;
  dispute_reason: string | null;
  promises: string[];
  tone_client: 'нейтральный' | 'позитивный' | 'негативный' | 'недовольный' | 'агрессивный' | string;
  tone_manager: 'нейтральный' | 'позитивный' | 'негативный' | 'спокойный' | 'оборонительный' | string;
  call_outcome: 'запись' | 'консультация' | 'отказ' | 'перезвон' | 'успешно' | 'не успешно' | 'перенесён' | 'автоответчик' | string;
  booking_status?: 'согласие' | 'отказ' | 'консультация' | 'не применимо' | string;
  client_issue?: string;
  // Суть обращения: услуга, дата, время, мастер
  call_datetime?: string | null;
  service?: string | null;
  date?: string | null;
  time?: string | null;
  master?: string | null;
  administrator_name?: string | null;

  // 8 обязательных параметров резюме звонка (по требованию пользователя):
  call_purpose?: string; // Цель обращения
  requested_service?: string; // Какую услугу хотел получить гость
  offered_master?: string; // Какого мастера предложил менеджер
  offered_price?: string; // Какую стоимость озвучили
  offered_date_time?: string; // Какие даты и время предложили
  is_booked_text?: string; // Состоялась ли запись
  unbooked_reason?: string; // Если запись не состоялась — по какой причине
  manager_next_steps?: string[]; // Какие дальнейшие действия необходимо выполнить менеджеру
  structured_summary?: StructuredCallSummary;

  // Оценка звонка по 10 критериям
  evaluation?: CallEvaluation;
  criteria_scores?: CallEvaluationCriterion[];

  // Цитаты из ЭТАПА 1 для подтверждения статуса записи (booking_status / call_outcome) на Pass 2
  booking_markers_quotes?: string[];
  date_time_offered_quote?: string | null;
}

export interface TokenUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface CallRecord {
  call_id: string;
  timestamp: string;
  duration_seconds: number;
  model_used: ModelType | GigaChatModel;
  transcript: string;
  summary: string;
  booking_status?: 'согласие' | 'отказ' | 'консультация' | 'не применимо' | string;
  key_facts: KeyFacts;
  trigger_phrases: string[];
  recommendations: string[];
  operator_score: number | null;
  operator_comment: string;
  operator_mistakes?: string[];
  tokens_used?: TokenUsage;
  structured_summary?: StructuredCallSummary;
  evaluation?: CallEvaluation;
  criteria_scores?: CallEvaluationCriterion[];
  
  // Custom metadata for rich display
  client_name?: string;
  operator_name?: string;
  spoken_operator_name?: string | null;
  audio_url?: string;
  status: 'processing' | 'completed' | 'failed' | 'needs_transcription' | 'no_speech' | 'Success' | 'missed' | 'Cancel' | 'Busy' | 'NotAvailable' | 'NotAllowed' | 'NotFound' | 'transcription_failed' | 'analysis_failed';
  transcription_status?: string;
  error_message?: string;

  // Connection type & audio source details
  source?: AudioSourceType;
  hall_source?: HallAudioSource;
  hall_id?: string;
  device_id?: string;
  started_at?: string;
  started_at_local?: string;
  started_at_timezone?: string;
  started_at_offset?: string;
  audio_sha256?: string;
  original_filename?: string;
  file_size_bytes?: number;
  segment_count?: number;
  requires_confirmation?: boolean;
  started_at_parse_status?: 'parsed' | 'manual_required' | 'confirmed';
  hall_inbox_s3_key?: string;
  hall_archive_s3_key?: string;
  phone_archive_s3_key?: string;
  audio_archive_encrypted?: boolean;
  audio_archive_deleted_at?: string;
  hall_ingestion_channel?: 'manual_batch' | 's3_inbox' | 'recorder_api';
  role_source?: 'channels' | 'diarization' | 'device' | 'mixed';
  hall_pair_key?: string;
  hall_minute_key?: string;
  hall_pair_status?: 'waiting_pair' | 'paired' | 'single_track_timeout';
  hall_pair_wait_until?: string;
  hall_pair_tracks?: {
    rx1?: HallPairTrackMeta;
    rx2?: HallPairTrackMeta;
  };
  hall_pair_sha256s?: string[];
  hall_pair_sync_offset_sec?: number;
  hall_pair_sync_method?: 'control_marker' | 'start_minute' | 'single_track';
  hall_missing_pair_track?: boolean;
  hall_missing_pair_note?: string;
  hall_format_conflict?: boolean;
  hall_format_conflict_warning?: string;
  hall_record_class?: string;
  hall_class?: HallConsultationClass;
  role_confidence?: HallRoleConfidence;
  hall_status_label?: string;
  hall_consultation?: HallConsultationData;
  hall_coverage?: HallAudioCoverageReport;
  hall_coverage_pct?: number;
  hall_coverage_incomplete?: boolean;
  hall_coverage_incomplete_label?: string;
  hall_coverage_pauses_count?: number;
  hall_dialogue_window_id?: string;
  hall_stitched_segment_ids?: string[];
  hall_stitched_segment_count?: number;
  hall_stitched_archive_keys?: string[];
  hall_window_ended_at?: string;
  transcript_incomplete?: boolean;
  failed_segments?: Array<{
    segmentIndex: number;
    channel?: 'L' | 'R' | 'mono';
    startSec?: number;
    endSec?: number;
    error?: string;
  }>;
  stt_billed_seconds?: number;
  stt_channels_count?: number;
  type?: 'incoming' | 'outgoing';
  is_answered?: boolean;
  is_demo?: boolean;
  salon_id?: string;
  vats_domain?: string;
  salon_scope?: string;

  // 152-ФЗ Personal Data & Consent Details
  client_phone?: string;
  full_phone?: string;
  client_phone_masked?: string;
  consent_id?: string;
  consent_status?: 'active' | 'not_applicable' | 'revoked';
  consent_purposes?: string[];
  consent_method?: 'voice' | 'written' | 'digital' | 'hall_signage';
  gigachat_model?: GigaChatModel;
  transcription_engine?: SttProvider | 'speechkit' | 'none' | string;
  anonymized?: boolean;
  retry_count?: number;
  last_retry_at?: string;
  auto_retry_count?: number;
  pending_asr_s3_key?: string;
  pending_asr_local_path?: string;
  pending_asr_wav_ready?: boolean;
  pending_asr_mime_type?: string;
  pending_asr_retry_after?: string;
  pending_asr_attempts?: number;
  pending_asr_last_error?: string;
  asr_fail_reason?: AsrFailReason | string;
  asr_failed_model?: string;
  asr_last_request_id?: string;
  asr_endpoint_path?: string;
  asr_catalog_verdict?: AsrCatalogVerdict | string;
  asr_catalog_summary?: string;
  asr_404_consecutive_failures?: number;
  pending_asr_alert_sent_at?: string;
  
  // TTL & S3 Archive Data (152-ФЗ)
  audio_deleted?: boolean;
  audio_deleted_at?: string;
  content_deleted?: boolean;
  content_deleted_at?: string;
  is_archived?: boolean;
  archived_at?: string;
  archive_s3_key?: string;

  // External integrations status
  sent_to_vk?: boolean;
  vk_sent_at?: string;
  sent_to_yclients?: boolean;
  yclients_sent_at?: string;

  // Categorical Manager Tags
  tags?: string[];

  // Next Steps list for administrator
  next_steps?: string[];
  next_steps_items?: NextStepItem[];
  next_steps_generated_at?: string;

  // Context Clarifications with AI (Yandex.GPT)
  context_clarifications?: ContextClarification[];

  // Результаты независимого второго прохода верификации по стенограмме
  verification_report?: CallVerificationReport;
  verification_flags?: string[];
  missed_opportunities?: { type: string; evidence: string; what_to_say: string }[];
  summary_source?: 'model' | 'template';
  mistakes_source?: 'model' | 'template' | 'модель → fallback';
  feedback_source?: 'model' | 'template';
  feedback_reason?: string;
  fallback_reason?: string;
}

export interface ContextClarification {
  id: string;
  question: string;
  answer: string;
  model: 'yandexgpt' | 'GigaChat' | string;
  provider: string;
  timestamp: string;
  tokens_used?: TokenUsage;
}

export interface NextStepItem {
  id: string;
  text: string;
  completed: boolean;
}

export interface ConsentRecord {
  consent_id: string;              // UUID
  client_phone_masked: string;     // "****123456"
  client_phone_hash: string;       // SHA-256 full phone number
  consent_date: string;            // ISO 8601
  consent_method: 'voice' | 'written' | 'digital' | 'hall_signage';
  consent_source: 'auto' | 'manual';
  call_id_origin?: string;         // ID of the originating call
  hall_id?: string;                // Идентификатор зала / зоны (для зальных записей, 152-ФЗ)
  consent_text_version: string;    // '1.0'
  purposes: string[];              // ['quality_control', 'ai_analysis', 'loyalty_program']
  data_categories: string[];       // ['phone', 'voice', 'call_content', 'name']
  third_party_sharing: boolean;
  status: 'active' | 'revoked' | 'not_applicable' | 'expired';
  revoked_date: string | null;
  retention_period_days: number;   // 90
  updated_at: string;              // ISO 8601
}

export interface AccessLogEntry {
  id?: string;
  timestamp: string;
  user: string;
  userId?: string;
  role?: string;
  action: 'read' | 'write' | 'export' | 'delete' | 'reanalyze' | 'consent_grant' | 'consent_revoke';
  category?: 'password' | 'settings' | 'delete' | 'user_management' | 'call' | 'consent' | 'system' | string;
  resource: string;
  ip: string;
  details?: string;
}

export type MegafonApiVersion = 'json_rpc' | 'rest_wcgp';

export interface MegafonConfig {
  apiVersion?: MegafonApiVersion;
  apiUrl?: string;
  reportId?: number;
  token: string;
  webhookUrl: string;
  autoImport: boolean;
  active: boolean;
  pollingEnabled?: boolean;
  pollingIntervalMinutes?: number;
  lastPollingTime?: string;
  lastCommunicationId?: string;
  lastPollingError?: string;
  lastPollingErrorClass?: string;
  lastPollingErrorAt?: string;
  lastPollingMethod?: string;
  lastPollingUrl?: string;
  lkLogin?: string;
  lkPassword?: string;

  // Режим REST API ВАТС (WCGP)
  restDomain?: string;
  restToken?: string;
  crmToken?: string;
  restPollingPeriod?: 'today' | 'yesterday' | 'this_week' | 'last_week' | 'this_month' | 'last_month';
}

export interface VkConfig {
  token: string;
  chatId: string;
  enabled: boolean;
  template: string;
  dailyReportEnabled?: boolean;
  dailyReportTime?: string; // HH:MM (после 21:00, по умолчанию '21:05')
  lastDailyReportDate?: string; // YYYY-MM-DD в часовом поясе салона
  lastDailyReportSentAt?: string; // ISO timestamp последней успешной отправки
  lastDailyReportError?: string; // текст последней ошибки автоотправки
}

export interface YclientsSyncedMaster {
  id: number;
  name: string;
  specialization?: string;
  position?: string;
  bookable?: boolean;
}

export interface YclientsConfig {
  login?: string;
  password?: string;
  userToken?: string;
  partnerToken: string;
  salonId: string;
  enabled: boolean;
  readOnly?: boolean;
  mastersSyncTime?: string; // HH:MM в часовом поясе салона (по умолчанию '08:00')
  syncedMasters?: YclientsSyncedMaster[]; // Кэш мастеров, синхронизированных из YClients
  lastMastersSyncDate?: string; // YYYY-MM-DD в часовом поясе салона
  lastMastersSyncAt?: string; // ISO timestamp последнего успешного обновления
  lastMastersSyncError?: string; // текст последней ошибки автообновления
}

export interface AutoCleanupSettings {
  enabled: boolean;
  logRetentionDays: number; // default: 30 days (TTL_LOG_DAYS)
  tempFilesRetentionDays: number; // default: 30 days (TTL_TEMP_DAYS)
  autoRunDaily: boolean; // default: true
  // Архивация звонков в S3 хранилище (152-ФЗ)
  archiveCallsToS3?: boolean; // default: true
  archiveOlderThanDays?: number; // default: 30 (TTL_LOG_DAYS)
  deleteLocalAfterArchive?: boolean; // default: false
  lastArchiveTimestamp?: string;
  lastArchiveStats?: {
    archivedCount: number;
    s3Key?: string;
    archiveSizeBytes?: number;
    timestamp: string;
  };
  lastRunTimestamp?: string;
  lastRunStats?: {
    logsCleaned: number;
    accessLogsCleaned: number;
    tempFilesCleaned: number;
    tempBytesCleaned: number;
    audioCleaned: number;
    contentCleaned: number;
    callsArchivedToS3?: number;
    timestamp: string;
  };
}

export interface S3ArchiveBatch {
  archive_id: string;
  created_at: string;
  s3_key: string;
  calls_count: number;
  size_bytes: number;
  retention_days: number;
  earliest_call?: string;
  latest_call?: string;
}

export interface S3ArchiveStatus {
  totalCalls: number;
  retentionDays: number;
  olderThanTtlCalls: number;
  alreadyArchivedCalls: number;
  pendingArchiveCalls: number;
  s3Configured: boolean;
  s3Bucket: string;
  s3Endpoint: string;
  s3Connected?: boolean;
  lastArchiveStats?: {
    archivedCount: number;
    s3Key?: string;
    archiveSizeBytes?: number;
    timestamp: string;
  };
  recentBatches?: S3ArchiveBatch[];
}

export interface SystemConfig {
  activeModel: ModelType | GigaChatModel;
  default_gigachat_model: GigaChatModel;
  transcriptionModel?: SttProvider;
  salonName?: string;
  megafon: MegafonConfig;
  vk: VkConfig;
  yclients: YclientsConfig;
  yandexSpeechKit?: { apiKey?: string; folderId?: string; configured?: boolean };
  tbankVoiceKit?: { configured?: boolean };
  gigaamV3?: { apiUrl?: string; variant?: GigaamModelVariant; configured?: boolean };
  yandexCloudConfigured?: boolean;
  gigachatConfigured?: boolean;
  encryptionActive?: boolean;
  customSystemPrompt?: string;
  credentials?: SystemCredentials;
  ttlSettings?: {
    audioDays: number;
    transcriptDays: number;
    fullDeleteDays: number;
    accessLogDays: number;
  };
  salonTimeZone?: string;
  autoCleanup?: AutoCleanupSettings;
  hallRecorderAuth?: HallRecorderKeyConfig;
  /** Включает строгий режим контракта (старый формат hall-inbox/ уходит в _unsorted только когда все источники переведены) */
  hallStrictContractEnabled?: boolean;
  /** Буфер ожидания парного файла (.wav/.json) до отправки сироты в _unsorted/ (мс, по умолчанию 120000) */
  hallOrphanGraceMs?: number;
  /** Максимальный размер одного сегмента для POST /api/hall/ingest (МБ, по умолчанию 50) */
  hallIngestMaxSegmentMb?: number;
  /** Клиентский детектор речи (VAD): включён по умолчанию */
  hallVadEnabled?: boolean;
  /** Клиентский VAD: минимальный порог RMS (0.002..0.25, по умолчанию 0.008) */
  hallVadMinRms?: number;
  /** Клиентский VAD: адаптивный запас над фоновым шумом (дБ, 3..24, по умолчанию 6) */
  hallVadAdaptiveMarginDb?: number;
  /** Клиентский VAD: пауза тишины после речи для закрытия сегмента (сек, 2..30, по умолчанию 8) */
  hallVadSilenceStopSec?: number;
  /** Клиентский VAD: пре-ролл буфер до первой детекции речи (мс, 500..3000, по умолчанию 1500) */
  hallVadPreRollMs?: number;
  /** Клиентский VAD: верхний предел сегмента при непрерывной речи (сек, 15..60, по умолчанию 60) */
  hallVadMaxSegmentSec?: number;
  /** Клиентский VAD: минимальная длительность отправляемого сегмента (сек, 0..20, по умолчанию 6) */
  hallVadMinSegmentSec?: number;
  /** Серверная склейка подряд идущих сегментов источника в диалоговое окно перед ASR */
  hallDialogueWindowEnabled?: boolean;
  /** Максимальная длительность диалогового окна перед ASR (мин, 2..30, по умолчанию 10) */
  hallDialogueWindowMaxMin?: number;
  /** Максимальный расчётный бюджет текста на диалоговое окно (символов, 2000..100000, по умолчанию 12000) */
  hallDialogueWindowMaxChars?: number;
  /** Длительность паузы тишины между сегментами для разрыва диалогового окна (сек, 60..1800, по умолчанию 120) */
  hallDialogueGapSplitSec?: number;
  /** Минимальная длительность закрытого диалогового окна для отправки в ASR/GigaChat (сек, 0..60, по умолчанию 10) */
  hallDialogueMinWindowSec?: number;
  /** Политика версионирования бакета S3 при деплое/проверке (по умолчанию preserve — не перезаписывает консоль) */
  hallS3VersioningMode?: HallS3VersioningMode;
  /** Включена ли периодическая серверная очистка неактуальных версий S3 */
  hallS3VersionCleanupEnabled?: boolean;
  /** Порог возраста неактуальных версий и delete markers в часах (0..720, по умолчанию 24) */
  hallS3VersionRetentionHours?: number;
  /** Интервал запуска периодической очистки версий S3 в часах (1..24, по умолчанию 6) */
  hallS3VersionCleanupIntervalHours?: number;
  /** Сводка последнего запуска серверной очистки неактуальных версий S3 */
  hallS3VersionCleanupLastRun?: HallS3VersionCleanupLastRun;
}

export type HallS3VersioningMode = 'preserve' | 'suspended' | 'enabled';

export interface HallS3VersionCleanupLastRun {
  ranAt: string;
  deletedVersions: number;
  deletedMarkers: number;
  freedBytes: number;
  scannedVersions: number;
  scannedMarkers: number;
  skippedCurrentVersions: number;
  retentionHours: number;
  versioningStatus?: string;
  error?: string | null;
}

export interface LogEntry {
  id: string;
  timestamp: string;
  type: 'info' | 'success' | 'error' | 'warning';
  module: 'speechkit' | 'gigachat' | 'consent' | 'cleanup' | 'megafon' | 'vk' | 'yclients' | 'hall' | 'system' | 'security' | string;
  message: string;
  details?: string;
}

export interface HourlyStatItem {
  hour: number;
  label: string;
  total: number;
  booked: number;
  declined: number;
  consultation: number;
  disputes: number;
  avgScore: number;
  missed: number;
}

export interface SentimentTrendItem {
  dateKey: string;
  label: string;
  shortLabel: string;
  dayOfWeek: string;
  total: number;
  positive: number;
  negative: number;
  neutral: number;
  posPct: number;
  negPct: number;
  neuPct: number;
  nsi: number;
  avgScore: number | null;
  disputes: number;
}

export interface DashboardStats {
  totalCalls: number;
  disputeRate: number;
  averageScore: number;
  successRate: number;
  totalConsents?: number;
  activeConsents?: number;
  loyaltyConsents?: number;
  toneStats: {
    client: { neutral: number; discontent: number; aggressive: number };
    manager: { neutral: number; calm: number; defensive: number };
  };
  hourlyStats?: HourlyStatItem[];
  sentimentTrends?: SentimentTrendItem[];
  hallSttBilling?: {
    callsCount: number;
    stereoCallsCount: number;
    monoCallsCount: number;
    incompleteCallsCount: number;
    totalSourceSeconds: number;
    totalBilledSeconds: number;
    totalBilledHours: number;
  };
}

export interface AnalysisResult {
  is_conversation?: boolean;
  transcript_summary: string;
  booking_status?: 'согласие' | 'отказ' | 'консультация' | 'не применимо' | string;
  formatted_transcript?: string;
  key_facts: {
    is_dispute: boolean;
    dispute_reason: string | null;
    tone_client: string;
    tone_manager: string;
    call_outcome: string;
    booking_status?: 'согласие' | 'отказ' | 'консультация' | 'не применимо' | string;
    client_issue: string | null;
    call_datetime?: string | null;
    service?: string | null;
    date?: string | null;
    time?: string | null;
    master?: string | null;
    administrator_name?: string | null;
    promises?: string[];
    // 8 обязательных параметров резюме:
    call_purpose?: string;
    requested_service?: string;
    offered_master?: string;
    offered_price?: string;
    offered_date_time?: string;
    is_booked_text?: string;
    unbooked_reason?: string;
    manager_next_steps?: string[];
    structured_summary?: StructuredCallSummary;
    evaluation?: CallEvaluation;
    criteria_scores?: CallEvaluationCriterion[];
    booking_markers_quotes?: string[];
    date_time_offered_quote?: string | null;
  };
  operator_score: number | null;
  operator_comment: string;
  spoken_operator_name?: string | null;
  operator_mistakes?: string[];
  recommendations: string | string[];
  structured_summary?: StructuredCallSummary;
  evaluation?: CallEvaluation;
  criteria_scores?: CallEvaluationCriterion[];
  missed_opportunities?: { type: string; evidence: string; what_to_say: string }[];
  verification_report?: CallVerificationReport;
  verification_flags?: string[];
  summary_source?: 'model' | 'template';
  mistakes_source?: 'model' | 'template' | 'модель → fallback';
  feedback_source?: 'model' | 'template';
  feedback_reason?: string;
  fallback_reason?: string;
  hall_class?: HallConsultationClass;
  role_confidence?: HallRoleConfidence;
  hall_status_label?: string;
  hall_consultation?: HallConsultationData;
}

export interface BatchAnalysisQueueFailedItem {
  callId: string;
  error: string;
  failedAt: string;
}

export interface BatchAnalysisQueueState {
  id: string;
  status: 'idle' | 'running' | 'completed' | 'paused';
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
  modelOverride?: string;
  sttProvider?: SttProvider;
  forceRetranscribe?: boolean;
  pendingCallIds: string[];
  processedCallIds: string[];
  failedCallIds: BatchAnalysisQueueFailedItem[];
  currentCallId?: string | null;
  totalCount: number;
  resumeCount?: number;
  lastResumedAt?: string;
}

export type NotificationType = 'call_analyzed' | 'dispute_detected' | 'booking_confirmed' | 'call_failed' | 'incoming_call';

export interface SystemNotification {
  id: string;
  call_id: string;
  timestamp: string;
  type: NotificationType;
  title: string;
  message: string;
  client_name: string;
  client_phone_masked?: string;
  operator_name: string;
  operator_score?: number | null;
  booking_status?: 'согласие' | 'отказ' | 'консультация' | 'не применимо' | string;
  is_dispute?: boolean;
  duration_seconds?: number;
  model_used?: string;
  read?: boolean;
}

