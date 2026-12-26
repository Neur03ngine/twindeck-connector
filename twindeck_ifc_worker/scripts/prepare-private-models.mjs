import { createClient } from '@supabase/supabase-js';
import { setTimeout } from 'node:timers/promises';
import { artifactReady, checkIfcRuntime, hasPendingModel, preparePrivateModel } from './lib/prepare-private-model.mjs';
import { loadIfcGraphValidator } from './lib/ifc-graph-validation.mjs';

const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) throw new Error('Configure NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in this service environment.');
const parsedUrl = new URL(url);
if ((parsedUrl.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(parsedUrl.hostname)) || parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) throw new Error('Invalid conversion service URL.');
const client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false },
  global: { fetch: (input, init = {}) => fetch(input, { ...init,
    signal: AbortSignal.any([AbortSignal.timeout(60000), ...(init.signal ? [init.signal] : [])]) }) },
});
const watch = process.argv.includes('--watch'), force = process.argv.includes('--force');
const prepareGraph = process.env.TWINDECK_KNOWLEDGE_GRAPH === 'true';
const validateGraph = prepareGraph ? await loadIfcGraphValidator() : undefined;
const refreshOrigin = process.env.TWINDECK_GRAPH_REFRESH_ORIGIN;
const refreshSecret = process.env.TWINDECK_GRAPH_SCHEDULER_SECRET;
const sitesToken = process.env.TWINDECK_GRAPH_REFRESH_SITES_TOKEN;
if (process.argv.includes('--require-graph-refresh') && !refreshOrigin) throw new Error('Configure the graph refresh origin.');
if (refreshOrigin && (!prepareGraph || !/^https:\/\/[a-z0-9.-]+$/i.test(refreshOrigin) || !refreshSecret || refreshSecret.length < 32)) {
  throw new Error('Configure an HTTPS graph refresh origin and the graph scheduler credential.');
}
const notified = new Set();
const retryAfter = new Map();
const homeIds = [...new Set([process.env.TWINDECK_PREPARE_HOME_ID, ...(process.env.TWINDECK_PREPARE_HOME_IDS?.split(',') || [])]
  .map(id => id?.trim().toLowerCase()).filter(Boolean))];
if (homeIds.some(id => !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(id))) {
  throw new Error('Invalid conversion home filter.');
}
if (process.argv.includes('--require-home-filter') && !homeIds.length) throw new Error('Configure at least one home for IFC preparation.');
if (watch) await checkIfcRuntime();
let stopped = false;
const shutdown = new AbortController();
for (const event of ['SIGINT', 'SIGTERM']) process.on(event, () => { stopped = true; shutdown.abort(); });
let reconcileAt = 0;

async function run() {
  if (watch && !force && Date.now() < reconcileAt) {
    const deferred = [...retryAfter].filter(([, until]) => until > Date.now()).map(([id]) => id);
    if (!await hasPendingModel(client, homeIds, prepareGraph, deferred)) return;
  }
  // Reconcile on startup, after errors, and periodically even if the
  // pending set is empty (new homes with already-prepared graphs).
  reconcileAt = 0;
  let after = '', completed = 0, failed = 0;
  const scannedHomes = new Set();
  for (;;) {
    let query = client.from('house_models').select('id,home_id,storage_path,status,expected_bytes').eq('status', 'ready').order('id').limit(100);
    if (homeIds.length) query = query.in('home_id', homeIds);
    if (after) query = query.gt('id', after);
    const models = await query;
    if (models.error) throw new Error('Private model inventory is unavailable.');
    if (!models.data?.length) break;
    const existing = await client.from('home_model_artifacts').select(prepareGraph ? 'model_id,pipeline_version,graph_path' : 'model_id,pipeline_version')
      .in('model_id', models.data.map(model => model.id));
    if (existing.error) throw new Error('Apply the prepared-model migration before starting the converter.');
    const ready = new Set((existing.data || []).filter(row => artifactReady(row, { watch, prepareGraph })).map(row => row.model_id));
    for (const model of models.data) {
      if (stopped) return;
      if (refreshOrigin) scannedHomes.add(model.home_id);
      if (!force && ready.has(model.id)) {
        retryAfter.delete(model.id);
        continue;
      }
      if (watch && (retryAfter.get(model.id) || 0) > Date.now()) continue;
      retryAfter.delete(model.id);
      try {
        await preparePrivateModel(client, model, { validateGraph });
        notified.delete(model.home_id);
        completed++;
      }
      catch (error) {
        if (watch) retryAfter.set(model.id, Date.now() + 5 * 60 * 1000);
        failed++;
        // Correlate retries without logging the household, storage path or private file name.
        const reference = /^[0-9a-f]{8}-/i.test(model.id) ? model.id.slice(0, 8) : 'unknown';
        console.error(`IFC model ${reference}:`, error instanceof Error ? error.message : 'A model conversion failed.');
        if (prepareGraph) {
          const status = await client.from('house_models').update({ graph_preparation_failed_at: new Date().toISOString() })
            .eq('id', model.id).eq('home_id', model.home_id).eq('status', 'ready');
          if (status.error) console.error('The IFC preparation failure could not be recorded.');
        }
      }
    }
    after = models.data.at(-1).id;
    if (models.data.length < 100) break;
  }
  for (const homeId of scannedHomes) {
    if (stopped) return;
    if (notified.has(homeId)) continue;
    try {
      const endpoint = new URL('/api/knowledge-graph/maintenance', refreshOrigin);
      endpoint.searchParams.set('homeId', homeId);
      const response = await fetch(endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { Authorization: `Bearer ${refreshSecret}`, ...(sitesToken ? { 'OAI-Sites-Authorization': `Bearer ${sitesToken}` } : {}) },
      });
      if (response.status !== 202) throw new Error('Graph refresh was not queued.');
      notified.add(homeId);
    } catch {
      failed++;
      console.error('Graph publication could not be queued. Check the Sites origin and scheduler credentials.');
    }
  }
  console.info(JSON.stringify({ prepared: completed, failed }));
  if (!failed) reconcileAt = Date.now() + (refreshOrigin ? 5 : 30) * 60000;
  if (failed && !watch) process.exitCode = 1;
}
do {
  try { await run(); } catch (error) {
    reconcileAt = 0;
    console.error(error instanceof Error ? error.message : 'Conversion scan failed.');
    if (!watch) process.exitCode = 1;
  }
  if (watch && !stopped) await setTimeout(30000, undefined, { signal: shutdown.signal })
    .catch(error => { if (!stopped) throw error; });
} while (watch && !stopped);
