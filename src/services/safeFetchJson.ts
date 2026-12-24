/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export interface SafeFetchJsonOptions {
  retryOnTransientEmptyOrGateway?: boolean;
  retryDelayMs?: number;
  fallbackError?: string;
}

export interface SafeFetchJsonResult<T = any> {
  res: Response;
  data: T | null;
  rawText: string;
}

const TRANSIENT_GATEWAY_STATUSES = new Set([502, 503, 504]);

function buildNonJsonErrorMessage(res: Response, fallbackError: string): string {
  if (TRANSIENT_GATEWAY_STATUSES.has(res.status)) {
    return `Сервер временно недоступен (HTTP ${res.status}) или перезапускается. Повторите попытку через пару секунд.`;
  }
  if (res.status >= 500) {
    return `Внутренняя ошибка сервера (HTTP ${res.status}). Повторите попытку чуть позже.`;
  }
  if (res.status === 404) {
    return 'Эндпоинт авторизации недоступен (HTTP 404). Обновите страницу и повторите попытку.';
  }
  return `${fallbackError} (пустой или некорректный ответ сервера, HTTP ${res.status}).`;
}

/**
 * Safely fetches and parses a JSON response without throwing raw
 * `Failed to execute 'json' on 'Response': Unexpected end of JSON input`
 * when the server or reverse proxy returns an empty/HTML response (e.g. 502/503/504 during restart).
 */
export async function fetchJsonSafe<T = any>(
  input: RequestInfo | URL,
  init?: RequestInit,
  options: SafeFetchJsonOptions = {}
): Promise<SafeFetchJsonResult<T>> {
  const {
    retryOnTransientEmptyOrGateway = true,
    retryDelayMs = 700,
    fallbackError = 'Ошибка соединения с сервером',
  } = options;

  const maxAttempts = retryOnTransientEmptyOrGateway ? 2 : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let res: Response;
    try {
      res = await fetch(input, init);
    } catch (networkErr: any) {
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        continue;
      }
      throw new Error(
        networkErr?.message && !String(networkErr.message).includes('Failed to fetch')
          ? String(networkErr.message)
          : 'Нет связи с сервером. Проверьте подключение и повторите попытку.'
      );
    }

    const rawText = await res.text();
    const trimmed = rawText.trim();
    let data: T | null = null;
    let parsedOk = false;

    if (trimmed.length > 0) {
      try {
        data = JSON.parse(trimmed) as T;
        parsedOk = true;
      } catch {
        parsedOk = false;
      }
    }

    const isTransientEmptyOrGateway =
      (!parsedOk && trimmed.length === 0) ||
      (!parsedOk && TRANSIENT_GATEWAY_STATUSES.has(res.status));

    if (isTransientEmptyOrGateway && attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      continue;
    }

    if (!parsedOk) {
      if (res.ok) {
        throw new Error(buildNonJsonErrorMessage(res, fallbackError));
      }
      throw new Error(buildNonJsonErrorMessage(res, fallbackError));
    }

    return { res, data, rawText };
  }

  throw new Error(fallbackError);
}
