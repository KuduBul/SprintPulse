import 'server-only';
import { prisma } from '@/lib/db/client';
import { auditLogger as defaultAuditLogger, type AuditLogger } from '@/lib/services/auditLogger';
import { buildAuditMetadata } from '@/lib/diagnostics/auditMetadata';
import { comparisonService as defaultComparisonService } from '@/lib/services/comparisonService';
import type { ComparisonService } from '@/lib/services/comparisonService';
import { buildExportDocument, toCsv, type ExportDocument } from '@/lib/diagnostics/core/exportRows';

/**
 * Export_Service (flow-experiment-support task 21.1; R19, R20.4).
 *
 * CSV and JSON of the Comparison_View data for the owner only. The experiment
 * is resolved through the Comparison_Service, so a foreign or missing ID is the
 * same not-found as anywhere else (R19.4) and nothing is written for it.
 *
 * The audit entry (`DIAG_EXPERIMENT_EXPORTED`) is written in a transaction
 * AFTER the document is built and BEFORE it is returned: when the audit insert
 * fails, the export is not handed out. Metadata is IDs, enums and counts only.
 */

export type ExportFormat = 'csv' | 'json';

export interface ExportResult {
  format: ExportFormat;
  contentType: string;
  /** A stable file name with no personal or source text. */
  filename: string;
  body: string;
}

export interface ExportService {
  /** The export document as data (JSON export). */
  toJson(userId: string, experimentId: string): Promise<ExportDocument>;
  toCsv(userId: string, experimentId: string): Promise<string>;
  /** Builds, audits and returns one export in the requested format. */
  export(userId: string, experimentId: string, format: ExportFormat): Promise<ExportResult>;
}

export interface ExportServiceDeps {
  auditLogger?: AuditLogger;
  comparisonService?: Pick<ComparisonService, 'inputs'>;
}

export function createExportService(deps: ExportServiceDeps = {}): ExportService {
  const audit = deps.auditLogger ?? defaultAuditLogger;
  const comparison = deps.comparisonService ?? defaultComparisonService;

  async function build(userId: string, experimentId: string) {
    const { columns, comparison: result, experimentId: id } = await comparison.inputs(userId, experimentId, {
      includeInProgress: true,
    });
    return { document: buildExportDocument(id, columns, result), connectionScopeId: result.connectionScopeId };
  }

  async function record(
    userId: string,
    experimentId: string,
    connectionScopeId: string,
    format: ExportFormat,
    rowCount: number,
  ): Promise<void> {
    await prisma.$transaction(async (tx) => {
      await audit.log(
        {
          action: 'DIAG_EXPERIMENT_EXPORTED',
          actor: userId,
          metadata: buildAuditMetadata({
            tenantKey: userId,
            experimentId,
            connectionScopeId,
            mode: format,
            itemCount: rowCount,
          }),
        },
        tx,
      );
    });
  }

  return {
    async toJson(userId, experimentId) {
      return (await build(userId, experimentId)).document;
    },
    async toCsv(userId, experimentId) {
      return toCsv((await build(userId, experimentId)).document);
    },
    async export(userId, experimentId, format) {
      const { document, connectionScopeId } = await build(userId, experimentId);
      await record(userId, experimentId, connectionScopeId, format, document.rows.length);
      if (format === 'csv') {
        return {
          format,
          contentType: 'text/csv; charset=utf-8',
          filename: `experiment-${experimentId}.csv`,
          body: toCsv(document),
        };
      }
      return {
        format,
        contentType: 'application/json; charset=utf-8',
        filename: `experiment-${experimentId}.json`,
        body: JSON.stringify(document),
      };
    },
  };
}

export const exportService = createExportService();
