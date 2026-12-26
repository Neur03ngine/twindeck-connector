import { createClient } from '@supabase/supabase-js';
import { setTimeout } from 'node:timers/promises';
import { checkRenovationRuntime, processRenovationRevision, RenovationEditError } from './lib/process-renovation-revision.mjs';

const endpoint = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
// The native IFC subprocesses only need local file access.
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!endpoint || !key) throw new Error('Configure the Supabase URL and service-role key for the revision worker.');
const url = new URL(endpoint);
const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.origin !== endpoint) throw new Error('Invalid Supabase worker endpoint.');
const project = process.env.TWINDECK_RENOVATION_WORKER_PROJECT_ID;
if (project !== undefined && !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(project)) {
  throw new Error('Invalid renovation project scope.');
}
await checkRenovationRuntime();

const client = createClient(endpoint, key, {
  auth: { persistSession: false, autoRefreshToken: false },
  global: { fetch: (input, init = {}) => fetch(input, { ...init,
    signal: AbortSignal.any([AbortSignal.timeout(60000), ...(init.signal ? [init.signal] : [])]) }) },
});
const watch = process.argv.includes('--watch');
let stopping = false;
let connected = false;
const shutdown = new AbortController();
for (const event of ['SIGINT', 'SIGTERM']) process.on(event, () => { stopping = true; shutdown.abort(); });
let nextDelay = 10000;
async function idle() {
  if (!watch || stopping) return;
  const delay = nextDelay;
  nextDelay = Math.min(120000, delay * 2);
  try { await setTimeout(delay, undefined, { signal: shutdown.signal }); }
  catch (error) { if (!stopping) throw error; }
}

do {
  try {
    const claim = await client.rpc('claim_renovation_revision', project ? { requested_project: project } : {});
    if (claim.error) throw new Error('Unable to claim a revision. Verify the Supabase migration.');
    if (watch && !connected) {
      console.info('IFC worker connected to the revision queue.');
      connected = true;
    }
    if (!claim.data) {
      await idle();
      continue;
    }
    nextDelay = 10000;
    const job = claim.data;
    let digest = null;
    let failure = 'Het IFC-model kon niet worden gevalideerd of verwerkt.';
    try { digest = await processRenovationRevision(client, job); }
    catch (error) {
      if (error instanceof RenovationEditError) failure = error.message;
      console.error('Revision processing:', error instanceof Error ? error.message : 'Unknown failure');
    }
    const finished = await client.rpc('finish_renovation_revision', {
      rev: job.id, lease: job.lease_id, digest,
      error_message: digest ? null : failure,
    });
    if (finished.error) throw new Error('Unable to confirm revision result. The worker will reclaim the expired lease.');
    console.info(finished.data ? (digest ? 'Revision ready.' : 'Revision failed.') : 'Revision lease elapsed.');
    if (!watch && (!digest || !finished.data)) process.exitCode = 1;
  } catch (error) {
    connected = false;
    console.error(error instanceof Error ? error.message : 'Revision worker failed.');
    if (!watch) process.exitCode = 1;
    await idle();
  }
} while (watch && !stopping);
