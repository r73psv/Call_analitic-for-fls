/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export const DEFAULT_MEGAFON_API_URL = 'https://data-api.cp.megafon.ru/v2.0';
export const DEFAULT_MEGAFON_REPORT_ID = 133186;
export const MAX_MEGAFON_WINDOW_DAYS = 366;

/**
 * Confirmed list of `get.mgf_calls` fields verified against Megafon Data API 2.0.
 * Requesting `get.mgf_calls` without `fields` or with unsupported coaching/analytics
 * fields triggers JSON-RPC `-32603 Internal error`.
 */
export const MEGAFON_MGF_CALLS_FIELDS = [
  'communication_id',
  'call_start_date',
  'call_start_time',
  'contact_phone_number',
  'call_direction',
  'call_status',
  'call_type',
  'virtual_phone_number',
  'employees',
  'call_total_duration',
  'call_talk_duration',
  'call_records',
  'call_finish_date_time',
] as const;

export type MegafonErrorClass =
  | 'validation_error'
  | 'auth_error'
  | 'params_error'
  | 'method_or_endpoint_error'
  | 'rate_limit'
  | 'server_error'
  | 'network_timeout';

export interface MegafonErrorMeta {
  errorClass: MegafonErrorClass;
  retryable: boolean;
  isAuthError: boolean;
  httpStatus?: number;
  rpcCode?: number;
  rpcMnemonic?: string;
  rpcField?: string;
  url: string;
  method: string;
  userMessage: string;
}

export class MegafonApiError extends Error {
  public readonly errorClass: MegafonErrorClass;
  public readonly retryable: boolean;
  public readonly isAuthError: boolean;
  public readonly httpStatus?: number;
  public readonly rpcCode?: number;
  public readonly rpcMnemonic?: string;
  public readonly rpcField?: string;
  public readonly url: string;
  public readonly method: string;
  public readonly userMessage: string;

  constructor(meta: MegafonErrorMeta) {
    super(meta.userMessage);
    this.name = 'MegafonApiError';
    this.errorClass = meta.errorClass;
    this.retryable = meta.retryable;
    this.isAuthError = meta.isAuthError;
    this.httpStatus = meta.httpStatus;
    this.rpcCode = meta.rpcCode;
    this.rpcMnemonic = meta.rpcMnemonic;
    this.rpcField = meta.rpcField;
    this.url = meta.url;
    this.method = meta.method;
    this.userMessage = meta.userMessage;
  }
}

export const MEGAFON_DATE_TIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

const FORBIDDEN_LEGACY_HOST_RE = /simple-api\.cp\.megafon\.ru/i;

export function isForbiddenLegacyMegafonUrl(rawUrl?: string | null): boolean {
  return FORBIDDEN_LEGACY_HOST_RE.test(String(rawUrl || '').trim());
}

/**
 * Normalizes Megafon JSON-RPC API URL.
 * Empty values or legacy deprecated `simple-api.cp.megafon.ru` are strictly replaced
 * with `https://data-api.cp.megafon.ru/v2.0`.
 */
export function normalizeMegafonApiUrl(rawUrl?: string | null): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed || isForbiddenLegacyMegafonUrl(trimmed)) {
    return DEFAULT_MEGAFON_API_URL;
  }
  return trimmed.replace(/\/+$/, '');
}

/**
 * Parses a Megafon report_id into a positive integer, or returns null if invalid/empty.
 */
export function parseMegafonReportId(rawId: unknown): number | null {
  if (rawId === undefined || rawId === null || rawId === '') return null;
  const num = Number(String(rawId).trim());
  if (!Number.isInteger(num) || num <= 0) return null;
  return num;
}

/**
 * Resolves effective Megafon report_id using preserve semantics:
 * explicit env/store positive integer -> fallback to DEFAULT_MEGAFON_REPORT_ID (133186).
 */
export function resolveMegafonReportId(rawId: unknown): number {
  return parseMegafonReportId(rawId) ?? DEFAULT_MEGAFON_REPORT_ID;
}

/**
 * Scrubs any token value from a log line so tokens NEVER appear in application logs.
 */
export function sanitizeMegafonLogText(text: string, token?: string): string {
  let safe = String(text || '');
  safe = safe.replace(/(access_token|token)\s*[:=]\s*["']?[^"'\s,&}]+["']?/gi, '$1=***');
  const cleanTok = String(token || '').trim();
  if (cleanTok.length >= 6) {
    safe = safe.split(cleanTok).join('***');
  }
  return safe;
}

export interface ValidatedMegafonCallsParams {
  url: string;
  token: string;
  report_id: number;
  date_from: string;
  date_till: string;
  fields: string[];
  limit: number;
}

/**
 * Strictly validates all required `get.mgf_calls` parameters BEFORE sending any network request.
 * Throws `MegafonApiError` (`errorClass: 'validation_error'`) on any violation.
 */
export function validateMegafonCallsRequestParams(input: {
  url?: string | null;
  token?: string | null;
  reportId?: unknown;
  dateFrom?: string | null;
  dateTill?: string | null;
  fields?: readonly string[] | null;
  limit?: number;
  method?: string;
}): ValidatedMegafonCallsParams {
  const method = input.method || 'get.mgf_calls';
  const rawUrl = String(input.url || '').trim();

  if (!rawUrl) {
    throw new MegafonApiError({
      errorClass: 'validation_error',
      retryable: false,
      isAuthError: false,
      url: DEFAULT_MEGAFON_API_URL,
      method,
      userMessage: `Ошибка конфигурации АТС МегаФон (${method}): не указан URL API.`,
    });
  }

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

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new MegafonApiError({
      errorClass: 'validation_error',
      retryable: false,
      isAuthError: false,
      url: rawUrl,
      method,
      userMessage: `Ошибка конфигурации АТС МегаФон (${method}): некорректный URL "${rawUrl}".`,
    });
  }

  if (parsedUrl.protocol !== 'https:') {
    throw new MegafonApiError({
      errorClass: 'validation_error',
      retryable: false,
      isAuthError: false,
      url: rawUrl,
      method,
      userMessage: `Ошибка конфигурации АТС МегаФон (${method}): требуется HTTPS URL (получен "${rawUrl}").`,
    });
  }

  const cleanToken = String(input.token || '').trim().replace(/^['"]|['"]$/g, '');
  if (
    !cleanToken ||
    cleanToken.length < 10 ||
    /example|placeholder/i.test(cleanToken)
  ) {
    throw new MegafonApiError({
      errorClass: 'validation_error',
      retryable: false,
      isAuthError: false,
      url: rawUrl,
      method,
      userMessage:
        'Токен АТС МегаФон (MEGAFON_TOKEN) не задан или содержит шаблонное значение. Укажите действующий токен в панели администратора.',
    });
  }

  const reportId = parseMegafonReportId(input.reportId);
  if (reportId === null) {
    throw new MegafonApiError({
      errorClass: 'validation_error',
      retryable: false,
      isAuthError: false,
      url: rawUrl,
      method,
      userMessage: `Ошибка параметров ${method}: обязательный параметр report_id должен быть положительным целым числом (по умолчанию ${DEFAULT_MEGAFON_REPORT_ID}).`,
    });
  }

  const dateFrom = String(input.dateFrom || '').trim();
  const dateTill = String(input.dateTill || '').trim();
  if (!MEGAFON_DATE_TIME_RE.test(dateFrom) || !MEGAFON_DATE_TIME_RE.test(dateTill)) {
    throw new MegafonApiError({
      errorClass: 'validation_error',
      retryable: false,
      isAuthError: false,
      url: rawUrl,
      method,
      userMessage: `Ошибка параметров ${method}: date_from и date_till обязательны и должны иметь формат YYYY-MM-DD HH:mm:ss.`,
    });
  }

  const fromMs = Date.parse(dateFrom.replace(' ', 'T') + 'Z');
  const tillMs = Date.parse(dateTill.replace(' ', 'T') + 'Z');
  if (isNaN(fromMs) || isNaN(tillMs)) {
    throw new MegafonApiError({
      errorClass: 'validation_error',
      retryable: false,
      isAuthError: false,
      url: rawUrl,
      method,
      userMessage: `Ошибка параметров ${method}: некорректные значения дат date_from="${dateFrom}" / date_till="${dateTill}".`,
    });
  }

  if (fromMs > tillMs) {
    throw new MegafonApiError({
      errorClass: 'validation_error',
      retryable: false,
      isAuthError: false,
      url: rawUrl,
      method,
      userMessage: `Ошибка параметров ${method}: дата начала (${dateFrom}) больше даты окончания (${dateTill}).`,
    });
  }

  const windowDays = (tillMs - fromMs) / (24 * 60 * 60 * 1000);
  if (windowDays > MAX_MEGAFON_WINDOW_DAYS) {
    throw new MegafonApiError({
      errorClass: 'validation_error',
      retryable: false,
      isAuthError: false,
      url: rawUrl,
      method,
      userMessage: `Ошибка параметров ${method}: период опроса (${Math.ceil(windowDays)} дн.) превышает лимит АТС МегаФон (${MAX_MEGAFON_WINDOW_DAYS} дн.). Сократите диапазон дат.`,
    });
  }

  const fields = Array.isArray(input.fields)
    ? input.fields.map((f) => String(f || '').trim()).filter(Boolean)
    : [];
  if (fields.length === 0) {
    throw new MegafonApiError({
      errorClass: 'validation_error',
      retryable: false,
      isAuthError: false,
      url: rawUrl,
      method,
      userMessage: `Ошибка параметров ${method}: обязательный параметр fields не может быть пустым (без fields API МегаФон возвращает -32603).`,
    });
  }

  const limit =
    typeof input.limit === 'number' && Number.isInteger(input.limit) && input.limit > 0
      ? Math.min(input.limit, 10000)
      : 1000;

  return {
    url: rawUrl,
    token: cleanToken,
    report_id: reportId,
    date_from: dateFrom,
    date_till: dateTill,
    fields,
    limit,
  };
}

/**
 * Classifies HTTP/JSON-RPC/network failures from Megafon Data API 2.0 into clear
 * actionable error classes for both retry/backoff policy and admin UI display.
 */
export function classifyMegafonJsonRpcError(input: {
  url: string;
  method: string;
  httpStatus?: number;
  httpStatusText?: string;
  rpcCode?: number;
  rpcMessage?: string;
  rpcMnemonic?: string;
  rpcField?: string;
  rawBodySnippet?: string;
  networkError?: any;
}): MegafonApiError {
  const { url, method, httpStatus, httpStatusText, rpcCode, rpcMessage, rpcMnemonic, rpcField, rawBodySnippet, networkError } = input;

  if (networkError) {
    const code = networkError?.code || networkError?.name || '';
    const isTimeout =
      networkError?.name === 'TimeoutError' ||
      networkError?.name === 'AbortError' ||
      code === 'ETIMEDOUT' ||
      code === 'ECONNABORTED';
    return new MegafonApiError({
      errorClass: 'network_timeout',
      retryable: true,
      isAuthError: false,
      url,
      method,
      userMessage: isTimeout
        ? `Таймаут ожидания ответа АТС МегаФон (${url}, метод ${method}). Проверьте доступность сети или повторите позже.`
        : `Сетевая ошибка при обращении к АТС МегаФон (${url}, метод ${method}): ${networkError?.message || String(networkError)}`,
    });
  }

  // JSON-RPC error object inside JSON response
  if (rpcCode !== undefined || rpcMessage) {
    const mnemonic = String(rpcMnemonic || '').trim();
    const field = String(rpcField || '').trim();
    const msg = String(rpcMessage || 'Неизвестная ошибка JSON-RPC').trim();

    const isAuth =
      rpcCode === -32001 ||
      mnemonic === 'access_token_invalid' ||
      /access token|unauthorized|forbidden/i.test(msg);
    if (isAuth) {
      return new MegafonApiError({
        errorClass: 'auth_error',
        retryable: false,
        isAuthError: true,
        httpStatus,
        rpcCode,
        rpcMnemonic: mnemonic,
        rpcField: field,
        url,
        method,
        userMessage: `Ошибка авторизации АТС МегаФон (${url}, метод ${method}, code ${rpcCode ?? '?'}): токен недействителен или истёк (${msg}). Проверьте MEGAFON_TOKEN в настройках.`,
      });
    }

    if (rpcCode === -32601 || mnemonic === 'method_not_found') {
      return new MegafonApiError({
        errorClass: 'method_or_endpoint_error',
        retryable: false,
        isAuthError: false,
        httpStatus,
        rpcCode,
        rpcMnemonic: mnemonic,
        rpcField: field,
        url,
        method,
        userMessage: `Метод JSON-RPC не найден на сервере МегаФон (${url}, метод ${method}, code ${rpcCode}): ${msg}.`,
      });
    }

    if (
      rpcCode === -32602 ||
      mnemonic === 'invalid_params' ||
      mnemonic === 'invalid_field' ||
      Boolean(field)
    ) {
      return new MegafonApiError({
        errorClass: 'params_error',
        retryable: false,
        isAuthError: false,
        httpStatus,
        rpcCode,
        rpcMnemonic: mnemonic,
        rpcField: field,
        url,
        method,
        userMessage: `Некорректные параметры запроса к АТС МегаФон (${url}, метод ${method}, code ${rpcCode ?? '?'}): ${msg}${mnemonic ? ` [${mnemonic}]` : ''}${field ? ` (поле: ${field})` : ''}.`,
      });
    }

    if (rpcCode === -32003 || /rate.?limit|too many requests/i.test(`${mnemonic} ${msg}`)) {
      return new MegafonApiError({
        errorClass: 'rate_limit',
        retryable: true,
        isAuthError: false,
        httpStatus,
        rpcCode,
        rpcMnemonic: mnemonic,
        rpcField: field,
        url,
        method,
        userMessage: `Превышен лимит запросов к АТС МегаФон (${url}, метод ${method}, code ${rpcCode ?? '?'}): ${msg}. Опрос будет автоматически повторен позже.`,
      });
    }

    return new MegafonApiError({
      errorClass: 'server_error',
      retryable: false,
      isAuthError: false,
      httpStatus,
      rpcCode,
      rpcMnemonic: mnemonic,
      rpcField: field,
      url,
      method,
      userMessage: `Внутренняя ошибка сервера АТС МегаФон (${url}, метод ${method}, code ${rpcCode ?? '?'}): ${msg}${mnemonic ? ` [${mnemonic}]` : ''}${field ? ` (поле: ${field})` : ''}.`,
    });
  }

  // Non-JSON or HTTP status error
  if (httpStatus === 401 || httpStatus === 403) {
    return new MegafonApiError({
      errorClass: 'auth_error',
      retryable: false,
      isAuthError: true,
      httpStatus,
      url,
      method,
      userMessage: `Доступ к АТС МегаФон отклонён (${url}, метод ${method}, HTTP ${httpStatus}). Проверьте MEGAFON_TOKEN.`,
    });
  }

  if (httpStatus === 429) {
    return new MegafonApiError({
      errorClass: 'rate_limit',
      retryable: true,
      isAuthError: false,
      httpStatus,
      url,
      method,
      userMessage: `АТС МегаФон временно ограничила частоту запросов (${url}, метод ${method}, HTTP 429).`,
    });
  }

  if (httpStatus === 404) {
    return new MegafonApiError({
      errorClass: 'method_or_endpoint_error',
      retryable: false,
      isAuthError: false,
      httpStatus,
      url,
      method,
      userMessage: `Конечная точка АТС МегаФон не найдена (${url}, метод ${method}, HTTP 404). Проверьте адрес API (${DEFAULT_MEGAFON_API_URL}).`,
    });
  }

  if (httpStatus && httpStatus >= 500) {
    return new MegafonApiError({
      errorClass: 'server_error',
      retryable: true,
      isAuthError: false,
      httpStatus,
      url,
      method,
      userMessage: `Сервер АТС МегаФон временно недоступен (${url}, метод ${method}, HTTP ${httpStatus}${httpStatusText ? ` ${httpStatusText}` : ''}).`,
    });
  }

  if (rawBodySnippet !== undefined) {
    return new MegafonApiError({
      errorClass: 'method_or_endpoint_error',
      retryable: Boolean(httpStatus && httpStatus >= 500),
      isAuthError: false,
      httpStatus,
      url,
      method,
      userMessage: `Ответ АТС МегаФон (${url}, метод ${method}, HTTP ${httpStatus ?? '?'}) не является JSON: ${rawBodySnippet.slice(0, 150) || 'пустое тело'}.`,
    });
  }

  return new MegafonApiError({
    errorClass: 'server_error',
    retryable: false,
    isAuthError: false,
    httpStatus,
    url,
    method,
    userMessage: `Ошибка опроса АТС МегаФон (${url}, метод ${method}, HTTP ${httpStatus ?? '?'}${httpStatusText ? ` ${httpStatusText}` : ''}).`,
  });
}

/**
 * Compares two Megafon `communication_id` values (numeric BigInt comparison when both are digits,
 * falling back to lexical comparison) and returns the maximum value.
 */
export function compareCommunicationIds(a?: string | number | null, b?: string | number | null): number {
  const sa = String(a ?? '').trim();
  const sb = String(b ?? '').trim();
  if (!sa && !sb) return 0;
  if (!sa) return -1;
  if (!sb) return 1;
  if (/^\d+$/.test(sa) && /^\d+$/.test(sb)) {
    const ba = BigInt(sa);
    const bb = BigInt(sb);
    return ba === bb ? 0 : ba > bb ? 1 : -1;
  }
  return sa.localeCompare(sb);
}

export function computeMaxCommunicationId(
  calls: Array<{ communication_id?: string | number | null; call_id?: string | null }>,
  previousMax?: string | number | null
): string | undefined {
  let maxId = String(previousMax ?? '').trim();
  for (const call of calls || []) {
    let raw = call?.communication_id !== undefined && call?.communication_id !== null
      ? String(call.communication_id).trim()
      : '';
    if (!raw && typeof call?.call_id === 'string' && call.call_id.startsWith('megafon-real-')) {
      raw = call.call_id.slice('megafon-real-'.length).trim();
    }
    if (!raw) continue;
    if (!maxId || compareCommunicationIds(raw, maxId) > 0) {
      maxId = raw;
    }
  }
  return maxId || undefined;
}
