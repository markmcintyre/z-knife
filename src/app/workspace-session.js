import { GeometryError } from '../geometry/errors.js';
import { acquireSessionLease, cleanupAbandonedSessions, removeOperation } from '../geometry/workspace.js';

function uuid(stage) {
  try {
    if (typeof globalThis.crypto?.randomUUID !== 'function') throw new Error('UUID generation is unavailable');
    return globalThis.crypto.randomUUID();
  } catch (error) {
    throw new GeometryError('STORAGE_UNAVAILABLE', 'Temporary storage is unavailable.', {
      stage, reason: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Owns temporary operations and keeps result files leased to this tab. */
export async function createWorkspaceSession() {
  const sessionId = uuid('session-lease');
  const lease = await acquireSessionLease(sessionId);
  try { await cleanupAbandonedSessions(); }
  catch (error) { await lease.close(); throw error; }
  const operations = new Set();
  let closed = false;
  const discard = async operationId => {
    if (!operations.has(operationId)) return;
    await removeOperation({ sessionId, operationId });
    operations.delete(operationId);
  };
  return {
    sessionId,
    begin() {
      if (closed) throw new GeometryError('STORAGE_UNAVAILABLE', 'Temporary storage is unavailable.', { stage: 'workspace', reason: 'Session is closed' });
      const operationId = uuid('workspace');
      operations.add(operationId);
      return { sessionId, operationId };
    },
    discard,
    async close() {
      if (closed) return;
      closed = true;
      let firstError;
      for (const operationId of operations) {
        try { await discard(operationId); } catch (error) { firstError ??= error; }
      }
      try { await lease.close(); } catch (error) { firstError ??= error; }
      try { await cleanupAbandonedSessions(); } catch (error) { firstError ??= error; }
      if (firstError) throw firstError;
    },
  };
}
