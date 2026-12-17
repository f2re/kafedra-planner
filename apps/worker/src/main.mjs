import { hostname } from 'node:os';
import { loadConfig } from '../../../packages/config/src/index.mjs';
import { createLogger } from '../../../packages/core/src/logger.mjs';
import { Database } from '../../../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../../../packages/storage/src/bootstrap.mjs';
import { acquireJob, completeJob, failJob } from '../../../packages/storage/src/jobs.mjs';
import {
  materializeNotificationDeliveries,
  processNotificationDeliveryJob
} from '../../../packages/notifications/src/service.mjs';
import { sweepDocumentAnalysis } from '../../../packages/ai/src/document-analysis.mjs';
import { syncProjectMemoryIfStale } from '../../../packages/ai/src/project-memory.mjs';
import { dispatchJob } from './processor.mjs';
import { applyProtocolRecognitionForJob } from './protocol-recognition-job.mjs';
import {
  applyProtocolProfileForJob,
  shouldApplyProtocolProfileForJob
} from './protocol-profile-job.mjs';

const config = loadConfig();
const logger = createLogger(config.logLevel, { service: 'worker' });
const database = new Database(config.databasePath, { migrationsDir: config.migrationsDir });
ensureDefaultWorkspace(database);
const workerId = `${hostname()}:${process.pid}`;
let stopping = false;
let nextNotificationSweep = 0;
let pendingLlm = null;
let analysisCursor = 0;
let nextAnalysisSweep = 0;
let nextMemorySweep = 0;
const optionalKinds = ['enrich_plan', 'enrich_document', 'classify_plan'];

function finishOptionalJob(job, error = null) {
  return database.transaction(() => {
    const current = database.get(`SELECT status, locked_by, attempts, lease_until FROM jobs
      WHERE id = ? AND payload_json = ?`, job.id, job.payload_json);
    if (current?.status !== 'running' || current.locked_by !== workerId
      || current.attempts !== job.attempts || current.lease_until <= new Date().toISOString()) return false;
    if (error) failJob(database, job, error);
    else completeJob(database, job.id);
    return true;
  });
}

function startOptionalJob(job, jobLogger) {
  pendingLlm = dispatchJob(database, job, jobLogger, config)
    .then(() => {
      if (finishOptionalJob(job)) jobLogger.info('optional model job completed');
    })
    .catch((error) => {
      finishOptionalJob(job, error);
      jobLogger.error('optional model job failed', { error: String(error?.stack || error) });
    })
    .finally(() => { pendingLlm = null; });
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    stopping = true;
    logger.info('worker stopping', { signal });
  });
}

logger.info('worker started', { workerId, databasePath: config.databasePath });
while (!stopping) {
  if (config.notificationDeliveryEnabled && Date.now() >= nextNotificationSweep) {
    nextNotificationSweep = Date.now() + config.notificationSweepMs;
    try {
      const sweep = materializeNotificationDeliveries(database, config);
      if (sweep.created || sweep.errors.length) {
        logger.info('notification delivery sweep', sweep);
      }
    } catch (error) {
      logger.error('notification delivery sweep failed', { error: String(error?.stack || error) });
    }
  }

  if (Date.now() >= nextAnalysisSweep) {
    try {
      analysisCursor = sweepDocumentAnalysis(database, config, analysisCursor, logger);
    } catch {
      logger.warn('optional document sweep failed');
      analysisCursor = 0;
    }
    nextAnalysisSweep = Date.now() + (analysisCursor ? 2_000 : 30_000);
  }

  if (Date.now() >= nextMemorySweep) {
    const memoryIntervalMs = Math.max(10_000, config.memorySweepMs || 60_000);
    nextMemorySweep = Date.now() + memoryIntervalMs;
    try {
      for (const ws of database.all('SELECT id FROM workspaces')) {
        syncProjectMemoryIfStale(database, ws.id, { maxAgeMs: memoryIntervalMs });
      }
    } catch (error) {
      logger.warn('project memory sweep failed', { error: String(error?.message || error) });
    }
  }
  const job = acquireJob(database, workerId, config.workerLeaseSeconds, new Date(), {
    exclusiveKinds: optionalKinds,
    excludeKinds: [
      ...(config.notificationDeliveryEnabled ? [] : ['deliver_notification']),
      ...(pendingLlm ? optionalKinds : [])
    ]
  });
  if (!job) {
    await new Promise((resolve) => setTimeout(resolve, config.workerPollMs));
    continue;
  }
  const jobLogger = logger.child({ jobId: job.id, jobKind: job.kind });
  if (optionalKinds.includes(job.kind)) {
    // One bounded optional request can run while new files keep importing.
    // Completion and failures are recorded only after the request settles.
    startOptionalJob(job, jobLogger);
    continue;
  }
  try {
    if (job.kind === 'deliver_notification') {
      await processNotificationDeliveryJob(database, job, jobLogger, config);
    } else {
      const applyProtocolProfile = shouldApplyProtocolProfileForJob(database, job);
      await dispatchJob(database, job, jobLogger, config);
      if (applyProtocolProfile) await applyProtocolProfileForJob(database, job, jobLogger);
      applyProtocolRecognitionForJob(database, job, jobLogger);
    }
    completeJob(database, job.id);
    jobLogger.info('job completed');
  } catch (error) {
    failJob(database, job, error);
    jobLogger.error('job failed', { error: String(error?.stack || error) });
  }
}

if (pendingLlm) await pendingLlm;
database.close();
logger.info('worker stopped');
