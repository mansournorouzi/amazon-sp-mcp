import axios from 'axios';
import { createGunzip, gunzip } from 'zlib';
import { pipeline } from 'stream/promises';
import type { Readable } from 'stream';
import { promisify } from 'util';
import { getSPAPIClient } from '../client/sp-api-client.js';
import type {
  GetReportResponse,
  GetReportDocumentResponse,
  ReportProcessingStatus,
} from '../types/sp-api.js';

// Limits for a report that is read into memory. The reports this server reads are far smaller; the
// limits stop a stalled, endless or hugely compressed download from hanging or crashing it.
const DOWNLOAD_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const MAX_REPORT_BYTES = 200 * 1024 * 1024;

const gunzipAsync = promisify(gunzip);

export interface PollOptions {
  maxWaitMs?: number;
  pollIntervalMs?: number;
  onStatusChange?: (status: ReportProcessingStatus) => void;
}

export interface ReportResult {
  status: ReportProcessingStatus;
  reportId: string;
  reportDocumentId?: string;
  error?: string;
}

/**
 * Poll for report completion
 * Returns when report is DONE, CANCELLED, or FATAL, or when timeout is reached
 */
export async function pollReportCompletion(
  reportId: string,
  options: PollOptions = {}
): Promise<ReportResult> {
  const { maxWaitMs = 300000, pollIntervalMs = 30000, onStatusChange } = options;

  const client = getSPAPIClient();
  const startTime = Date.now();
  let lastStatus: ReportProcessingStatus | null = null;

  while (Date.now() - startTime < maxWaitMs) {
    const report = await client.get<GetReportResponse>(
      `/reports/2021-06-30/reports/${reportId}`,
      undefined,
      {
        rateLimitCategory: 'getReport',
      }
    );

    const currentStatus = report.processingStatus;

    // Notify of status change
    if (currentStatus !== lastStatus) {
      lastStatus = currentStatus;
      onStatusChange?.(currentStatus);
    }

    // Check terminal states
    if (currentStatus === 'DONE') {
      return {
        status: 'DONE',
        reportId,
        reportDocumentId: report.reportDocumentId,
      };
    }

    if (currentStatus === 'CANCELLED') {
      return {
        status: 'CANCELLED',
        reportId,
        error:
          'Amazon cancelled the report. This usually means it has no data for these dates, or that the dates are not allowed for this report.',
      };
    }

    if (currentStatus === 'FATAL') {
      return {
        status: 'FATAL',
        reportId,
        reportDocumentId: report.reportDocumentId, // may hold Amazon's explanation
        error: 'Amazon could not produce the report',
      };
    }

    // Still processing, wait and retry
    await sleep(pollIntervalMs);
  }

  // Timeout
  return {
    status: lastStatus || 'IN_QUEUE',
    reportId,
    error: `Timeout waiting for report completion (waited ${maxWaitMs}ms)`,
  };
}

async function getReportDocument(reportDocumentId: string): Promise<GetReportDocumentResponse> {
  return getSPAPIClient().get<GetReportDocumentResponse>(
    `/reports/2021-06-30/documents/${reportDocumentId}`,
    undefined,
    { rateLimitCategory: 'getReportDocument' }
  );
}

/**
 * Download and decompress report document
 */
export async function downloadReportDocument(reportDocumentId: string): Promise<string> {
  // Get the pre-signed URL
  const docInfo = await getReportDocument(reportDocumentId);

  // Download the document
  const response = await axios.get(docInfo.url, {
    responseType: 'arraybuffer',
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    maxContentLength: MAX_DOWNLOAD_BYTES,
  });

  const data = Buffer.from(response.data);
  return decodeText(
    docInfo.compressionAlgorithm === 'GZIP'
      ? await gunzipAsync(data, { maxOutputLength: MAX_REPORT_BYTES })
      : data
  );
}

/** Most reports are UTF-8; some older ones are Windows-1252, which is never valid UTF-8 by accident. */
function decodeText(data: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return new TextDecoder('windows-1252').decode(data);
  }
}

/**
 * Download a report document piece by piece, for reports too large to hold in memory.
 * `read` receives the decompressed bytes and may stop early; the download is then closed.
 */
export async function streamReportDocument<T>(
  reportDocumentId: string,
  read: (chunks: AsyncIterable<Uint8Array>) => Promise<T>,
  timeoutMs: number
): Promise<T> {
  const docInfo = await getReportDocument(reportDocumentId);
  const signal = AbortSignal.timeout(timeoutMs);
  const response = await axios.get<Readable>(docInfo.url, { responseType: 'stream', signal });

  if (docInfo.compressionAlgorithm !== 'GZIP') {
    try {
      return await read(response.data);
    } finally {
      response.data.destroy();
    }
  }

  const unzipped = createGunzip();
  const download = pipeline(response.data, unzipped, { signal });
  // Reading `unzipped` below reports the same failure; this only keeps it from being unhandled,
  // including the expected "premature close" when `read` stops early.
  download.catch(() => {});
  try {
    return await read(unzipped);
  } finally {
    unzipped.destroy();
    response.data.destroy();
  }
}

export interface ReportRequest {
  dataStartTime?: string;
  dataEndTime?: string;
  marketplaceIds?: string[];
  reportOptions?: Record<string, string>;
  pollOptions?: PollOptions;
}

/**
 * Request a report and wait until it is ready. Returns the ID of the document to download.
 */
export async function requestReport(
  reportType: string,
  options: ReportRequest = {}
): Promise<{ reportDocumentId: string; reportId: string }> {
  const client = getSPAPIClient();

  // Create the report request
  const createResponse = await client.post<{ reportId: string }>(
    '/reports/2021-06-30/reports',
    {
      reportType,
      ...(options.dataStartTime && { dataStartTime: options.dataStartTime }),
      ...(options.dataEndTime && { dataEndTime: options.dataEndTime }),
      ...(options.marketplaceIds && { marketplaceIds: options.marketplaceIds }),
      ...(options.reportOptions && { reportOptions: options.reportOptions }),
    },
    { rateLimitCategory: 'createReport' }
  );

  const reportId = createResponse.reportId;

  // Poll for completion
  const result = await pollReportCompletion(reportId, options.pollOptions);

  if (result.status !== 'DONE' || !result.reportDocumentId) {
    const message = result.error || `Report failed with status: ${result.status}`;
    throw new Error(message + (await failureReason(result)));
  }

  return { reportDocumentId: result.reportDocumentId, reportId };
}

/** Amazon can attach a document that explains a failed report. Best effort: never hides the failure. */
async function failureReason(result: ReportResult): Promise<string> {
  if (result.status !== 'FATAL' || !result.reportDocumentId) {
    return '';
  }
  try {
    const text = (await downloadReportDocument(result.reportDocumentId)).trim();
    return text ? `. Amazon says: ${text.slice(0, 500)}` : '';
  } catch {
    return '';
  }
}

/**
 * Request a report, wait for it and download it
 */
export async function requestAndDownloadReport(
  reportType: string,
  options: ReportRequest = {}
): Promise<{ data: string; reportId: string }> {
  const { reportDocumentId, reportId } = await requestReport(reportType, options);
  return { data: await downloadReportDocument(reportDocumentId), reportId };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
