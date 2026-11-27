import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';

const options = JSON.parse(readFileSync('/data/options.json', 'utf8'));
const endpoint = options.supabase_url?.trim().replace(/\/$/, '');
const key = options.supabase_worker_key?.trim();
const graphHome = options.graph_home_id?.trim();
const graphHomes = (options.graph_home_ids || []).map(id => id.trim()).filter(Boolean);
if (graphHome) graphHomes.push(graphHome);
if (!endpoint || !key || key.length < 40 || !endpoint.startsWith('https://')) {
  throw new Error('Configure the TwinDeck Supabase URL and worker credential in the Home Assistant app.');
}
if (graphHomes.some(id => !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id))) {
  throw new Error('Configure exact home UUIDs for IFC graph preparation.');
}
if (options.graph_only && !graphHomes.length) throw new Error('Configure at least one home for graph-only preparation.');

process.setgroups([]);
process.setgid('node');
process.setuid('node');
delete process.env.SUPERVISOR_TOKEN;
process.env.NEXT_PUBLIC_SUPABASE_URL = endpoint;
process.env.SUPABASE_SERVICE_ROLE_KEY = key;
if (!graphHomes.length) {
  await import('./scripts/renovation-worker.mjs');
} else {
  const children = [
    spawn(process.execPath, ['scripts/prepare-private-models.mjs', '--watch', '--require-home-filter'], { stdio: 'inherit', env: { ...process.env,
      TWINDECK_KNOWLEDGE_GRAPH: 'true', TWINDECK_PREPARE_HOME_IDS: graphHomes.join(',') } }),
  ];
  if (!options.graph_only) children.push(spawn(process.execPath, ['scripts/renovation-worker.mjs', '--watch'], { stdio: 'inherit' }));
  console.log(`IFC graph preparation started for ${new Set(graphHomes).size} configured home(s).`);
  let stopping = false;
  function stop(failed) {
    if (stopping) return;
    stopping = true;
    if (failed) process.exitCode = 1;
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  }
  process.on('SIGTERM', () => stop(false));
  process.on('SIGINT', () => stop(false));
  for (const child of children) {
    child.once('error', () => stop(true));
    child.once('exit', () => stop(true));
  }
}
