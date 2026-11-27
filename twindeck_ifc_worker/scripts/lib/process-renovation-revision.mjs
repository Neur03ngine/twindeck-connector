import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validatePreparedManifest } from './prepare-private-model.mjs';

const maxBytes = 50 * 1024 * 1024;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const nativeScript = file => fileURLToPath(new URL('../' + file, import.meta.url));
const editMessages = new Map([
  ['edit-target', 'Het gekozen IFC-object ontbreekt in de basisrevisie.'],
  ['wall-target', 'Het gekozen object is geen wand in de basisrevisie.'],
  ['wall-fillings', 'Deze wand bevat deuren of ramen. Bevestig dat die ook mogen worden verwijderd.'],
  ['wall-dependants', 'Deze wand heeft gekoppelde onderdelen die eerst afzonderlijk moeten worden aangepast.'],
  ['wall-dimensions', 'Kies twee verschillende punten en geldige afmetingen voor de wand.'],
  ['wall-storey', 'De gekozen IFC-verdieping heeft geen bruikbare plaatsing.'],
  ['feature-target', 'Kies een opening, deur of raam dat bij deze IFC-wand hoort.'],
  ['feature-fit', 'De opening past niet in de gekozen wand. Kies twee punten op de wand en controleer hoogte en onderkant.'],
  ['feature-geometry', 'De opening kon niet betrouwbaar worden aangepast in deze wandgeometrie.'],
]);

export class RenovationEditError extends Error {}

function runPython(python, args, time) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: time });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output = (output + chunk.slice(0, 120)).slice(0, 120); });
    child.once('error', reject);
    child.once('close', code => {
      const message = code === 2 ? editMessages.get(output.trim()) : undefined;
      if (code === 0) resolve();
      else reject(message ? new RenovationEditError(message) : new Error('Native IFC processing failed.'));
    });
  });
}

export async function checkRenovationRuntime(python = process.env.TWINDECK_IFC_PYTHON || 'python') {
  converterThreadArgs();
  try { await runPython(python, ['-c', 'import ifcopenshell.geom; import ifcopenshell.util.shape'], 15000); }
  catch { throw new Error('IfcOpenShell could not start. Configure TWINDECK_IFC_PYTHON with an allowed Python and IfcOpenShell installation.'); }
}

function converterThreadArgs() {
  const threads = process.env.TWINDECK_IFC_THREADS;
  if (threads === undefined) return [];
  if (!/^[1-8]$/.test(threads)) throw new Error('TWINDECK_IFC_THREADS must be an integer between 1 and 8.');
  return ['--threads', threads];
}

async function download(storage, filename) {
  const result = await storage.download(filename);
  if (result.error || !result.data || result.data.size <= 0 || result.data.size > maxBytes) throw new Error('IFC input is missing or too large.');
  return Buffer.from(await result.data.arrayBuffer());
}

function revisionPrefix(job) {
  if (![job.home_id, job.project_id, job.id, job.lease_id].every(value => typeof value === 'string' && uuid.test(value))) {
    throw new Error('Invalid revision claim.');
  }
  return `${job.home_id}/${job.project_id}/${job.id}/`;
}

async function sourceBytes(client, bucket, job, prefix) {
  if (job.kind === 'import') {
    if (!/^[a-f0-9]{64}$/.test(job.upload_sha256)) throw new Error('Invalid upload digest.');
    const bytes = await download(bucket, `${prefix}input-${job.upload_sha256}.ifc`);
    if (sha256(bytes) !== job.upload_sha256) throw new Error('The imported IFC does not match its upload.');
    return bytes;
  }
  if (!job.parent_id && job.kind === 'copy') {
    const [home, model, name, ...extra] = String(job.base_path).split('/');
    if (home !== job.home_id || !uuid.test(model) || name !== 'model.ifc' || extra.length) throw new Error('Invalid source model path.');
    return download(client.storage.from('twindeck-models'), job.base_path);
  }
  const prefixForParent = `${job.home_id}/${job.project_id}/${job.parent_id}/`;
  if (!['copy', 'edit'].includes(job.kind) || !uuid.test(job.parent_id) || !job.parent_prefix?.startsWith(prefixForParent)
    || !uuid.test(job.parent_prefix.slice(prefixForParent.length, -1)) || !job.parent_prefix.endsWith('/')) throw new Error('Invalid parent model path.');
  const bytes = await download(bucket, job.parent_prefix + 'model.ifc');
  if (sha256(bytes) !== job.parent_hash) throw new Error('The parent IFC no longer matches its digest.');
  return bytes;
}

export async function processRenovationRevision(client, job, { python = process.env.TWINDECK_IFC_PYTHON || 'python', run = runPython, temporaryRoot = tmpdir() } = {}) {
  const prefix = revisionPrefix(job);
  const bucket = client.storage.from('twindeck-renovation');
  const root = path.resolve(temporaryRoot);
  const directory = await mkdtemp(path.join(root, 'twindeck-renovation-'));
  try {
    const bytes = await sourceBytes(client, bucket, job, prefix);
    const source = path.join(directory, 'source.ifc');
    const input = job.kind === 'edit' ? path.join(directory, 'model.ifc') : source;
    const output = path.join(directory, 'prepared');
    const edit = path.join(directory, 'edit.json');
    await writeFile(source, bytes);
    if (job.kind === 'edit') await writeFile(edit, JSON.stringify(job.edit));
    await run(python, [nativeScript('renovation-ifc.py'), source, input, ...(job.kind === 'edit' ? ['--edit', edit] : [])], 3 * 60000);
    const ifc = input === source ? bytes : await readFile(input);
    if (ifc.length > maxBytes) throw new Error('Edited IFC exceeded its size limit.');
    const hash = sha256(ifc);
    await run(python, [nativeScript('convert_ifc.py'), input, '--output', output, ...converterThreadArgs()], 20 * 60000);
    const manifestBytes = await readFile(path.join(output, 'manifest.json'));
    const manifest = validatePreparedManifest(JSON.parse(manifestBytes), hash);
    const glb = await readFile(path.join(output, manifest.glb));
    const metadata = await readFile(path.join(output, manifest.metadata));
    if (glb.length > maxBytes || metadata.length > maxBytes || sha256(glb) !== manifest.glbSha256 || sha256(metadata) !== manifest.metadataSha256) {
      throw new Error('Invalid revision viewer files.');
    }
    for (const [name, content, contentType] of [
      ['model.ifc', ifc, 'application/octet-stream'],
      [manifest.glb, glb, 'model/gltf-binary'],
      [manifest.metadata, metadata, 'application/json'],
      ['manifest.json', manifestBytes, 'application/json'],
    ]) {
      const uploaded = await bucket.upload(`${prefix}${job.lease_id}/${name}`, content, { contentType, upsert: false });
      if (uploaded.error) throw new Error('Revision output could not be uploaded.');
    }
    return hash;
  } finally {
    const resolved = path.resolve(directory);
    if (path.dirname(resolved) !== root || !path.basename(resolved).startsWith('twindeck-renovation-')) throw new Error('Unsafe revision cleanup path.');
    await rm(resolved, { recursive: true, force: true });
  }
}
