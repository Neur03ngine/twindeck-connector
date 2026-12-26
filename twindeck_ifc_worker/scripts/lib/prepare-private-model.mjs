import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

export const PIPELINE_VERSION = 'twindeck-glb-12';

export function compatiblePipelines(watch) {
  // HA 1.0.6 wrote v11. Keep complete artifacts on upgrade and reserve
  // palette regeneration for explicit backfills or new revisions.
  return watch && PIPELINE_VERSION === 'twindeck-glb-12'
    ? [PIPELINE_VERSION, 'twindeck-glb-11'] : [PIPELINE_VERSION];
}

export function artifactReady(row, { watch, prepareGraph }) {
  return Boolean(compatiblePipelines(watch).includes(row.pipeline_version) && (!prepareGraph || row.graph_path));
}

// An empty embed with is.null is a PostgREST anti-join. Ask for one
// candidate, never the private file inventory, on idle watch ticks.
export async function hasPendingModel(client, homeIds, prepareGraph, deferred) {
  let query = client.from('house_models')
    .select('id,ready:home_model_artifacts!home_model_artifacts_model_home_fk()')
    .eq('status', 'ready').in('ready.pipeline_version', compatiblePipelines(true))
    .is('ready', null).limit(1);
  if (prepareGraph) query = query.not('ready.graph_path', 'is', null);
  if (homeIds.length) query = query.in('home_id', homeIds);
  if (deferred.length) query = query.not('id', 'in', '(' + deferred.slice(0, 100).join(',') + ')');
  const { data, error } = await query;
  // Older PostgREST installations without the relation can still scan.
  if (error?.code === 'PGRST200' || error?.code === 'PGRST201') return true;
  if (error || !Array.isArray(data)) throw Error('Private model queue is unavailable.');
  return data.length !== 0;
}

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const MAX_BYTES = 50 * 1024 * 1024;
const MAX_GRAPH_BYTES = 1500000;

async function preparedGraph(metadata, modelId, homeId, sourceHash, validateGraph) {
  const graph = metadata.knowledgeGraph;
  // The converter uses the immutable source hash as its standalone model ID.
  // Bind it to the private model version only after checking both identities.
  if (graph?.modelId !== sourceHash || graph.revision !== sourceHash
    || !Array.isArray(graph.entities) || graph.entities.length >= 2000
    || !Array.isArray(graph.relations) || graph.relations.length > 5000) {
    throw new Error('The native IFC graph is missing, invalid, or exceeds its graph limit.');
  }
  const guids = new Set(graph.entities.map(entity => entity?.guid));
  if (guids.size !== graph.entities.length || [...guids].some(guid => typeof guid !== 'string' || !guid || guid.length > 512)
    || graph.relations.some(relation => !relation?.id || !guids.has(relation.from) || !guids.has(relation.to))) {
    throw new Error('The native IFC graph contains invalid IFC references.');
  }
  const extraction = { ...graph, modelId };
  const bytes = Buffer.from(JSON.stringify(extraction));
  if (bytes.length > MAX_GRAPH_BYTES) throw new Error('The native IFC graph exceeds its graph size limit.');
  let budget;
  try { budget = await validateGraph(homeId, extraction); }
  catch { throw new Error('The native IFC graph could not be validated for publication.'); }
  return { bytes, budget };
}

export function validatePreparedManifest(manifest, sourceHash) {
  if (manifest.schemaVersion !== 1 || manifest.pipelineVersion !== PIPELINE_VERSION || manifest.sourceSha256 !== sourceHash
    || !/^[a-f0-9]{24}$/.test(manifest.cacheKey) || !/^[a-f0-9]{64}$/.test(manifest.glbSha256)
    || !/^[a-f0-9]{64}$/.test(manifest.metadataSha256)
    || !/^[a-f0-9.]+\.glb$/.test(manifest.glb) || !/^[a-f0-9.]+\.metadata\.json$/.test(manifest.metadata)) {
    throw new Error('Converter returned an invalid artifact set.');
  }
  return manifest;
}

export function converterThreadArgs() {
  const threads = process.env.TWINDECK_IFC_THREADS;
  if (threads === undefined) return [];
  if (!/^[1-8]$/.test(threads)) throw new Error('TWINDECK_IFC_THREADS must be an integer between 1 and 8.');
  return ['--threads', threads];
}

export async function checkIfcRuntime(python = process.env.TWINDECK_IFC_PYTHON || 'python') {
  converterThreadArgs();
  const check = fileURLToPath(new URL('../ifc_runtime.py', import.meta.url));
  try { await promisify(execFile)(python, [check], { windowsHide: true, timeout: 60000 }); }
  catch { throw new Error('Configure TWINDECK_IFC_PYTHON with both IfcOpenShell runtimes. Check scripts/ifc_runtime.py.'); }
}

function nativeConvert(source, output, python, prepareGraph) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, [fileURLToPath(new URL('../convert_ifc.py', import.meta.url)), source, '--output', output,
      ...converterThreadArgs(), ...(prepareGraph ? ['--allow-metadata-only'] : [])],
      { windowsHide: true, stdio: 'ignore', timeout: 20 * 60000 });
    child.once('error', () => reject(new Error('Native converter could not start. Configure TWINDECK_IFC_PYTHON and install IfcOpenShell.')));
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('Native IFC conversion failed.')));
  });
}

function spatialContextEntries(entities) {
  const indexed = new Map(Object.values(entities).map(entity => [entity.guid, entity]));
  const context = new Map();
  for (const entity of indexed.values()) {
    const path = new Map();
    let parent = entity;
    while (parent && !context.has(parent.guid) && !path.has(parent.guid)) {
      path.set(parent.guid, parent);
      const ancestor = [parent.parentGuid, parent.fillsOpeningGuid, parent.storeyGuid].find(guid => guid !== parent.guid && indexed.has(guid));
      parent = indexed.get(ancestor);
    }
    let buildingGuid = context.get(parent?.guid)?.building_guid ?? null;
    let storeyGuid = context.get(parent?.guid)?.storey_guid ?? null;
    for (const part of [...path.values()].reverse()) {
      if (part.ifcClass === 'IfcBuilding') { buildingGuid = part.guid; storeyGuid = null; }
      if (part.ifcClass === 'IfcBuildingStorey') storeyGuid = part.guid;
      context.set(part.guid, { guid: part.guid, ifc_class: part.ifcClass, building_guid: buildingGuid, storey_guid: storeyGuid });
    }
  }
  return [...context.values()];
}

/** Service-side only. Publish the inventory row last, after every hash-checked file exists. */
export async function preparePrivateModel(client, model, { python = process.env.TWINDECK_IFC_PYTHON || 'python', convert = nativeConvert,
  temporaryRoot = tmpdir(), validateGraph } = {}) {
  if (!uuid.test(model.id) || !uuid.test(model.home_id) || model.storage_path !== `${model.home_id}/${model.id}/model.ifc` || model.status !== 'ready') {
    throw new Error('Invalid ready-model identity.');
  }
  const root = path.resolve(temporaryRoot);
  const directory = await mkdtemp(path.join(root, 'twindeck-ifc-'));
  try {
    const bucket = client.storage.from('twindeck-models');
    if (validateGraph && (!Number.isSafeInteger(model.expected_bytes) || model.expected_bytes < 1 || model.expected_bytes > MAX_BYTES)) {
      throw new Error('Missing or invalid expected IFC file size.');
    }
    const downloaded = await bucket.download(model.storage_path);
    if (downloaded.error || !downloaded.data) throw new Error('Private IFC download failed.');
    if (!downloaded.data.size || downloaded.data.size > MAX_BYTES) throw new Error('Private IFC is empty or exceeds its size limit.');
    if (validateGraph && downloaded.data.size !== model.expected_bytes) throw new Error('Downloaded IFC size differs from the expected size.');
    const bytes = new Uint8Array(await downloaded.data.arrayBuffer());
    const sourceHash = sha(bytes), source = path.join(directory, 'source.ifc'), output = path.join(directory, 'prepared');
    await writeFile(source, bytes);
    await convert(source, output, python, Boolean(validateGraph));
    const manifest = validatePreparedManifest(JSON.parse(await readFile(path.join(output, 'manifest.json'), 'utf8')), sourceHash);
    const glb = await readFile(path.join(output, manifest.glb)), metadata = await readFile(path.join(output, manifest.metadata));
    if (sha(glb) !== manifest.glbSha256 || sha(metadata) !== manifest.metadataSha256 || glb.length > MAX_BYTES || metadata.length > MAX_BYTES) {
      throw new Error('Converted artifact hashes or sizes are invalid.');
    }
    const parsed = JSON.parse(metadata.toString('utf8'));
    if (parsed.schemaVersion !== 1 || parsed.sourceSha256 !== sourceHash || parsed.cacheKey !== manifest.cacheKey) throw new Error('Converted metadata does not match the source.');
    const prefix = `${model.home_id}/${model.id}/prepared/${manifest.cacheKey}/`;
    const files = [[manifest.glb, glb, 'model/gltf-binary'], [manifest.metadata, metadata, 'application/json'],
      ['manifest.json', Buffer.from(JSON.stringify(manifest)), 'application/json']];
    let graphArtifact;
    if (validateGraph) {
      const { bytes: content, budget } = await preparedGraph(parsed, model.id, model.home_id, sourceHash, validateGraph);
      const graphHash = sha(content), graphName = `${graphHash}.graph.json`;
      files.push([graphName, content, 'application/json']);
      graphArtifact = { graph_path: prefix + graphName, graph_sha256: graphHash, graph_bytes: content.length, ...budget };
    }
    for (const [name, content, contentType] of files) {
      const uploaded = await bucket.upload(prefix + name, content, { contentType, upsert: true });
      if (uploaded.error) throw new Error('Private artifact upload failed.');
    }
    // The immutable source may have been retired while the native job was running.
    const current = await client.from('house_models').select('id').eq('id', model.id).eq('home_id', model.home_id).eq('status', 'ready').maybeSingle();
    if (current.error || !current.data) throw new Error('The source model is no longer ready.');
    // Persist room context during every native upload conversion, including models
    // which have never been opened in the browser. No IFC identities are merged.
    const roomLabel = value => String(value || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 255);
    const rooms = Object.values(parsed.entities || {}).filter(entity => entity.ifcClass === 'IfcSpace').map(room => ({
      home_id: model.home_id, kind: 'ifc_entity', external_key: `${model.id}:${room.guid}`,
      label: roomLabel(room.longName || room.name || room.guid), source_model_id: model.id, ifc_guid: room.guid,
      // Preserve the state assigned by model-version reconciliation on conflict.
      ifc_class: 'IfcSpace', source: 'ifc',
      room_storey_name: roomLabel(room.storeyName) || null, room_area_m2: room.floorAreaM2 ?? null,
      room_area_source: room.floorAreaSource || null,
    }));
    for (let start = 0; start < rooms.length; start += 200) {
      // Restored rooms may already carry labels and links even when their
      // original IFC contains no shapes. Retain the existing room record.
      const saved = await client.from('home_nodes').upsert(rooms.slice(start, start + 200), {
        onConflict: 'home_id,kind,external_key', ignoreDuplicates: parsed.metadataOnly === true,
      });
      if (saved.error) throw new Error('Room details could not be published. Apply the room-details migration first.');
    }
    const index = await client.from('home_model_indexes').select('parser_version').eq('home_id', model.home_id)
      .eq('model_id', model.id).eq('claimed_sha256', sourceHash).eq('verification', 'server_verified').maybeSingle();
    if (index.error) throw new Error('The verified model index could not be checked.');
    if (index.data && index.data.parser_version < 4) {
      const entries = spatialContextEntries(parsed.entities || {});
      for (let start = 0; start < entries.length; start += 200) {
        const saved = await client.rpc('enrich_verified_model_spatial_context', {
          requested_home: model.home_id, requested_model: model.id, source_hash: sourceHash,
          entries: entries.slice(start, start + 200),
        });
        if (saved.error) throw new Error('The verified model’s spatial context could not be published.');
      }
    }
    const row = { model_id: model.id, home_id: model.home_id, source_sha256: sourceHash, pipeline_version: PIPELINE_VERSION,
      manifest_path: prefix + 'manifest.json', glb_path: prefix + manifest.glb, metadata_path: prefix + manifest.metadata,
      ...graphArtifact, prepared_at: new Date().toISOString() };
    const published = await client.from('home_model_artifacts').upsert(row, { onConflict: 'model_id' });
    if (published.error) throw new Error('Artifact inventory could not be published. Apply the prepared-model migration first.');
    return row;
  } finally {
    const resolved = path.resolve(directory);
    if (!resolved.startsWith(root + path.sep) || !path.basename(resolved).startsWith('twindeck-ifc-')) throw new Error('Unsafe temporary cleanup path.');
    await rm(resolved, { recursive: true, force: true });
  }
}
