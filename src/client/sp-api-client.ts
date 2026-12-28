import axios, { AxiosInstance, AxiosRequestConfig, AxiosResponse } from 'axios';
import { getConfig } from '../config/index.js';
import { getTokenManager } from '../auth/token-manager.js';
import { getRateLimiter } from './rate-limiter.js';

export interface SPAPIRequestOptions {
  rateLimitCategory?: string;
  retries?: number;
  retryDelay?: number;
  /** Read-only guard: when true, any method other than GET is refused before a request is sent. */
  getOnly?: boolean;
}

export class SPAPIError extends Error {
  constructor(
    message: string,
    public statusCode?: number,
    public errorCode?: string,
    public retryable: boolean = false
  ) {
    super(message);
    this.name = 'SPAPIError';
  }
}

export class SPAPIClient {
  private client: AxiosInstance;

  constructor() {
    const config = getConfig();

    this.client = axios.create({
      baseURL: config.SP_API_ENDPOINT,
      // Without these a stalled or endless response would hang the tool call forever.
      timeout: 60_000,
      maxContentLength: 50 * 1024 * 1024,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'amazon-sp-mcp/1.0.0 (Language=TypeScript)',
      },
    });

    // Add request interceptor to attach access token
    this.client.interceptors.request.use(async (requestConfig) => {
      const tokenManager = getTokenManager();
      const accessToken = await tokenManager.getAccessToken();

      requestConfig.headers['x-amz-access-token'] = accessToken;
      requestConfig.headers['x-amz-date'] = new Date().toISOString();

      return requestConfig;
    });
  }

  async get<T>(
    path: string,
    params?: Record<string, unknown>,
    options: SPAPIRequestOptions = {}
  ): Promise<T> {
    return this.request<T>({
      method: 'GET',
      url: path,
      params,
      ...options,
    });
  }

  async post<T>(
    path: string,
    data?: unknown,
    options: SPAPIRequestOptions = {}
  ): Promise<T> {
    return this.request<T>({
      method: 'POST',
      url: path,
      data,
      ...options,
    });
  }

  async put<T>(
    path: string,
    data?: unknown,
    options: SPAPIRequestOptions = {}
  ): Promise<T> {
    return this.request<T>({
      method: 'PUT',
      url: path,
      data,
      ...options,
    });
  }

  async delete<T>(path: string, options: SPAPIRequestOptions = {}): Promise<T> {
    return this.request<T>({
      method: 'DELETE',
      url: path,
      ...options,
    });
  }

  private async request<T>(
    config: AxiosRequestConfig & SPAPIRequestOptions
  ): Promise<T> {
    const {
      rateLimitCategory = 'default',
      retries = 3,
      retryDelay = 1000,
      getOnly = false,
      ...axiosConfig
    } = config;

    // Enforced before the rate limiter and before any network I/O, so a read-only tool can never
    // send a write, whatever its caller passes.
    const method = (axiosConfig.method || 'GET').toUpperCase();
    if (getOnly && method !== 'GET') {
      throw new SPAPIError(
        `Refused ${method} ${axiosConfig.url}: this request is restricted to GET (read-only).`,
        undefined,
        'READ_ONLY_VIOLATION',
        false
      );
    }

    const rateLimiter = getRateLimiter(rateLimitCategory);

    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= retries; attempt++) {
      // Acquire a rate-limit token for every attempt, retries included, so a retry cannot jump
      // ahead of other queued calls in the same category and exceed Amazon's quota.
      await rateLimiter.acquire();
      try {
        const response: AxiosResponse<T> = await this.client.request(axiosConfig);
        return response.data;
      } catch (error) {
        lastError = this.handleError(error);

        // Only retry on retryable errors
        if (lastError instanceof SPAPIError && lastError.retryable && attempt < retries) {
          const delay = retryDelay * Math.pow(2, attempt); // Exponential backoff
          await this.sleep(delay);
          continue;
        }

        throw lastError;
      }
    }

    throw lastError;
  }

  private handleError(error: unknown): Error {
    if (axios.isAxiosError(error)) {
      const status = error.response?.status;
      const data = error.response?.data;

      // Rate limiting
      if (status === 429) {
        return new SPAPIError(
          'Rate limited by Amazon SP-API. Please try again later.',
          429,
          'RATE_LIMITED',
          true
        );
      }

      // Authentication errors
      if (status === 401) {
        return new SPAPIError(
          'Authentication failed. Please check your LWA credentials.',
          401,
          'UNAUTHORIZED',
          false
        );
      }

      if (status === 403) {
        // Keep the generic hint, but append Amazon's own message: a missing app role,
        // an unauthorized marketplace and a revoked grant all return 403, and only the
        // errors[] text tells them apart.
        const apiError = data?.errors?.[0];
        const amazonMessage = apiError?.message || data?.message;
        const details = apiError?.details;
        const suffix = amazonMessage
          ? ` Amazon says: ${amazonMessage}${details ? ` (${details})` : ''}`
          : '';
        return new SPAPIError(
          `Access forbidden. Please verify your seller permissions.${suffix}`,
          403,
          apiError?.code || 'FORBIDDEN',
          false
        );
      }

      // Server errors (retryable)
      if (status && status >= 500) {
        return new SPAPIError(
          `Amazon SP-API server error: ${status}`,
          status,
          'SERVER_ERROR',
          true
        );
      }

      // Client errors. Amazon returns errors[] with code + message + (often) details;
      // the details field names the offending argument, so surface it instead of dropping it.
      if (status && status >= 400) {
        const apiError = data?.errors?.[0];
        const baseMessage = apiError?.message || data?.message || error.message;
        const details = apiError?.details;
        const errorMessage = details ? `${baseMessage} (${details})` : baseMessage;
        const errorCode = apiError?.code || 'CLIENT_ERROR';
        return new SPAPIError(errorMessage, status, errorCode, false);
      }

      // Our own timeout. Only a GET is repeated: repeating createReport could start a second report.
      if (error.code === 'ECONNABORTED') {
        return new SPAPIError(
          'Amazon did not answer in time.',
          undefined,
          'TIMEOUT',
          (error.config?.method ?? 'get').toLowerCase() === 'get'
        );
      }

      // Network errors (retryable)
      if (error.code === 'ECONNRESET' || error.code === 'ETIMEDOUT') {
        return new SPAPIError(
          `Network error: ${error.message}`,
          undefined,
          'NETWORK_ERROR',
          true
        );
      }

      return new SPAPIError(error.message);
    }

    if (error instanceof Error) {
      return error;
    }

    return new Error(String(error));
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

// Singleton instance
let clientInstance: SPAPIClient | null = null;

export function getSPAPIClient(): SPAPIClient {
  if (!clientInstance) {
    clientInstance = new SPAPIClient();
  }
  return clientInstance;
}
