import { readFile, writeFile, rename, mkdir, stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { HomeAssistant } from './home-assistant.mjs';
import { boundedJson, cloudOrigin, meterStatisticsRequest, sanitizeState, validateJob, VERSION } from './protocol.mjs';
import { automationFingerprint } from './automations.mjs';
import { runConnectorOcr } from './ocr.mjs';
import { archiveHistoryRequest, sanitizeArchiveValue, usageHistoryRequest } from './archive.mjs';
import { cameraRequest } from './camera.mjs';

const pendingBytesLimit = 16 * 1024 * 1024;

export class Connector {
  constructor({ origin, pairingCode, sitesServiceToken = '', ocrToken = '', homeAssistant, dataDirectory = '/data', fetcher = fetch, log = console.log, monotonicNow = () => performance.now(), wallNow = () => Date.now() }) {
    this.origin = origin; this.pairingCode = pairingCode; this.ha = homeAssistant; this.dataDirectory = dataDirectory; this.fetcher = fetcher; this.log = log;
    this.results = []; this.executed = new Set(); this.stopped = false;
    this.archiveQueue = []; this.archiveSave = Promise.resolve();
    this.sitesServiceToken = sitesServiceToken;
    this.ocrToken = ocrToken;
    this.monotonicNow = monotonicNow;
    this.wallNow = wallNow;
  }
  cloudNow() {
    return this.cloudClock ? this.cloudClock.serverNow + Math.max(0, this.monotonicNow() - this.cloudClock.observedAt) : this.wallNow();
  }
  async cloud(path, input, token) {
    const startedAt = this.monotonicNow();
    const signal = AbortSignal.any([AbortSignal.timeout(15000), ...(this.abort ? [this.abort.signal] : [])]);
    const response = await this.fetcher(`${this.origin}/api/devices/connector/${path}`, { method: 'POST', redirect: 'error', signal,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(this.sitesServiceToken ? { 'OAI-Sites-Authorization': `Bearer ${this.sitesServiceToken}` } : {}) }, body: JSON.stringify(input) });
    if (!response.ok) { const error = new Error(`TwinDeck returned HTTP ${response.status}.`); error.status = response.status; throw error; }
    let value;
    try { value = await boundedJson(response, 500000); } catch { throw new Error('TwinDeck returned an invalid connector response.'); }
    if (value.protocol !== VERSION) throw new Error('Unsupported TwinDeck connector protocol.');
    // Job deadlines use the cloud clock, which can differ from the HA host's.
    // HTTPS authenticates this Date header. Add its rounding interval and the
    // full round trip so network/body delays can only shorten a job's lifetime.
    const observedAt = this.monotonicNow(), serverDate = Date.parse(response.headers.get('date') || '');
    this.cloudClock = Number.isFinite(serverDate) ? { serverNow: serverDate + 1000 + Math.max(0, observedAt - startedAt), observedAt } : undefined;
    return value;
  }
  async pair() {
    const file = join(this.dataDirectory, 'connection.json');
    let saved;
    try { saved = JSON.parse(await readFile(file, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw new Error('Cannot read connector credentials. Restore the add-on data or pair again.'); }
    // Changing the origin never forwards an existing credential to another server.
    if (saved?.origin === this.origin && /^[a-f0-9]{64}$/.test(saved.token) && (!this.pairingCode || saved.pairingCode === this.pairingCode)) { this.credentials = saved; return; }
    if (!/^[a-f0-9]{32}$/.test(this.pairingCode || '')) throw new Error('Enter a fresh pairing code from TwinDeck settings.');
    const response = await this.cloud('claim', { pairingCode: this.pairingCode });
    if (!/^[a-f0-9]{64}$/.test(response.token) || typeof response.connectorId !== 'string') throw new Error('Invalid pairing response.');
    const credentials = { origin: this.origin, token: response.token, connectorId: response.connectorId, pairingCode: this.pairingCode };
    await mkdir(this.dataDirectory, { recursive: true, mode: 0o700 });
    await writeFile(file + '.tmp', JSON.stringify(credentials), { mode: 0o600 }); await rename(file + '.tmp', file);
    this.credentials = credentials; this.log('Paired with your TwinDeck home.');
  }
  async execute(raw) {
    if (this.executed.has(raw?.id)) return;
    if (this.executed.size > 1000) this.executed.clear();
    if (typeof raw?.id === 'string') this.executed.add(raw.id);
    try {
      const job = validateJob(raw, this.cloudNow());
      if (!this.ha.connected) throw new Error('Home Assistant is offline.');
      const camera = cameraRequest(job.path, job.method);
      if (camera) {
        const { sessionId, offer, candidates } = job.body;
        const viewers = this.ha.cameraViewers;
        const state = this.ha.states.get(camera.entityId)?.state;
        const result = camera.action === 'close' ? viewers.close(sessionId)
          : !state || ['off', 'unknown', 'unavailable'].includes(state) ? { error: 'unavailable' }
          : camera.action === 'poll' ? viewers.poll(sessionId, candidates)
          : viewers.offer(sessionId, camera.entityId, offer);
        return { id: job.id, ok: true, result };
      }
      const usage = job.method === 'GET' && usageHistoryRequest(job.path, this.cloudNow());
      if (usage) {
        if (!this.ha.states.has(usage.id)) throw new Error('Unknown energy device.');
        const history = await this.ha.request(usage.recorder, 'GET');
        if (!Array.isArray(history) || history.length > 1) throw new Error('Invalid energy history.');
        const result = history.map(series => series.map(row => {
          if (row.entity_id !== usage.id) throw new Error('Unexpected energy device.');
          const value = sanitizeArchiveValue(usage.id, row.state, row.attributes);
          const brightness = value.attributes.brightness;
          return { entity_id: usage.id, state: ['on', 'off', 'playing', 'paused', 'idle', 'standby', 'buffering'].includes(value.state) ? value.state : 'unknown',
            attributes: Number.isInteger(brightness) ? { brightness } : {},
            last_changed: row.last_changed, last_updated: row.last_updated };
        }));
        if (Buffer.byteLength(JSON.stringify(result)) > 490000) throw new Error('Energy history is too large.');
        return { id: job.id, ok: true, result };
      }
      const meterStatistics = meterStatisticsRequest(job.path, job.method);
      if (meterStatistics) {
        const { entityIds, start, end } = meterStatistics;
        const values = await this.ha.rpc('recorder/statistics_during_period', { start_time: start, end_time: end,
          statistic_ids: entityIds, period: 'day', types: ['sum'], units: { energy: 'kWh', volume: 'm³' } });
        if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('Invalid meter statistics.');
        const result = {};
        for (const id of entityIds) {
          if (!Object.hasOwn(values, id)) continue;
          const rows = values[id];
          if (!Array.isArray(rows) || rows.length > 370) throw new Error('Invalid meter statistics.');
          result[id] = rows.map(row => {
            if (!Number.isSafeInteger(row?.start) || !Number.isSafeInteger(row?.end) || row.end <= row.start) {
              throw new Error('Invalid meter-statistics period.');
            }
            return { start: row.start, end: row.end, sum: Number.isFinite(row.sum) ? row.sum : null };
          });
        }
        return { id: job.id, ok: true, result };
      }
      const automationRead = job.method === 'GET' && job.path.startsWith('/config/automation/config/twindeck_auto_');
      if (job.method === 'POST' && job.body?.description) {
        const description = JSON.parse(job.body.description);
        if (description.twindeck === 2 && description.definition.timezone !== this.ha.timezone) throw new Error('Home timezone changed.');
      }
      let result;
      const historyId = archiveHistoryRequest(job.path);
      if (historyId && !this.ha.archive?.ids.has(historyId)) throw new Error('Entity is outside the requested archive.');
      try { result = await this.ha.request(job.path, job.method, job.body); }
      catch (error) { if (automationRead && error.status === 404) return { id: job.id, ok: true, result: { exists: false } }; throw error; }
      if (job.path === '/config') result = { unit_system: { temperature: result.unit_system?.temperature }, time_zone: result.time_zone };
      else if (job.path === '/states') result = result.map(sanitizeState);
      else if (job.path.startsWith('/states/')) result = sanitizeState(result);
      else if (historyId) {
        result = result.map(series => series.map(row => {
          if (row.entity_id !== historyId || typeof row.state !== 'string') throw new Error('Unexpected history entity.');
          return { entity_id: historyId, ...sanitizeArchiveValue(historyId, row.state, row.attributes),
            last_changed: row.last_changed, last_updated: row.last_updated };
        }));
      } else if (job.path.startsWith('/history/period/')) result = result.map(series => series.map(sanitizeState));
      else if (automationRead) result = { exists: true, fingerprint: await automationFingerprint(result) };
      else result = null; // Service responses can contain unrelated entity data.
      if (Buffer.byteLength(JSON.stringify(result)) > 490000) throw new Error('Home Assistant result is too large.');
      return { id: job.id, ok: true, result };
    } catch {
      this.log('A device operation was not confirmed. Check Home Assistant and the device state.');
      return { id: typeof raw?.id === 'string' ? raw.id : '', ok: false };
    }
  }
  async restoreArchive() {
    const file = join(this.dataDirectory, 'archive-pending.json');
    try {
      if ((await stat(file)).size > pendingBytesLimit) throw new Error('Invalid pending archive.');
      const saved = JSON.parse(await readFile(file, 'utf8'));
      if (saved.origin === this.origin && saved.connectorId === this.credentials.connectorId && Array.isArray(saved.batches)) {
        this.archiveQueue = saved.batches;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') this.log('Pending archive data could not be restored. Home Assistant Recorder can supply available history.');
    }
  }
  persistArchive() {
    const file = join(this.dataDirectory, 'archive-pending.json');
    const save = async () => {
      const data = JSON.stringify({ origin: this.origin, connectorId: this.credentials.connectorId, batches: this.archiveQueue });
      await writeFile(file + '.tmp', data, { mode: 0o600 });
      await rename(file + '.tmp', file);
    };
    this.archiveSave = this.archiveSave.catch(() => {}).then(save);
    return this.archiveSave;
  }
  async queueArchive(batches) {
    if (!batches?.length) return;
    this.archiveQueue.push(...batches);
    let bytes = 1024 + this.archiveQueue.reduce((total, batch) => total + Buffer.byteLength(JSON.stringify(batch)) + 1, 0);
    while (bytes > pendingBytesLimit && this.archiveQueue.length) {
      bytes -= Buffer.byteLength(JSON.stringify(this.archiveQueue.shift())) + 1;
    }
    await this.persistArchive();
  }
  async runArchive(signal) {
    while (!signal.aborted) {
      try {
        const batches = await this.ha.archiveCheckpoint?.();
        await this.queueArchive(batches);
      } catch {
        this.log('Device archive checkpoint could not be saved. Retrying automatically.');
      }
      await sleep(this.ha.archive?.session?.start != null ? 60000 : 3000, undefined, { signal }).catch(() => {});
    }
  }
  async exchange() {
    const snapshot = this.ha.snapshot();
    const serialized = JSON.stringify(snapshot);
    if (Buffer.byteLength(serialized) > 1500000) { const error = new Error('Home Assistant snapshot exceeds the connector limit of 1.5 MB.'); error.permanent = true; throw error; }
    // Upload changes promptly and re-confirm an unchanged snapshot periodically.
    const sendSnapshot = serialized !== this.lastSnapshot || Date.now() - (this.lastSnapshotAt || 0) >= 15000;
    const sent = []; let bytes = 0;
    for (const result of this.results) { const size = Buffer.byteLength(JSON.stringify(result)); if (bytes + size > 500000) break; sent.push(result); bytes += size; }
    const head = this.archiveQueue[0];
    const archive = head && bytes + (sendSnapshot ? Buffer.byteLength(serialized) : 0) + Buffer.byteLength(JSON.stringify(head)) < 2048000 ? head : null;
    const response = await this.cloud('exchange', { ...(sendSnapshot ? { snapshot } : {}), results: sent, ...(archive ? { archive } : {}) }, this.credentials.token);
    if (Object.hasOwn(response, 'archiveEntityIds')) this.ha.configureArchive?.(response.archiveEntityIds);
    if (archive && response.archiveAck === archive.id && this.archiveQueue[0]?.id === archive.id) {
      this.archiveQueue.shift();
      try { await this.persistArchive(); } catch { this.log('Archive acknowledgement will be recovered on the next checkpoint.'); }
    }
    if (sendSnapshot) { this.lastSnapshot = serialized; this.lastSnapshotAt = Date.now(); }
    this.results = this.results.slice(sent.length);
    if (!Array.isArray(response.jobs) || response.jobs.length > 10) throw new Error('Invalid connector job list.');
    this.results.push(...(await Promise.all(response.jobs.map(job => this.execute(job)))).filter(Boolean));
    return this.results.length ? 0 : Math.max(1000, Math.min(10000, Number(response.pollAfterMs) || 3000));
  }
  wake() {
    this.wakePending = true;
    this.idle?.abort();
  }
  async listenForWork(signal) {
    let retryMs = 1000;
    while (!signal.aborted) {
      try {
        const response = await this.fetcher(`${this.origin}/api/devices/connector/wake`, {
          method: 'GET', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(330000)]),
          headers: { Accept: 'text/event-stream', Authorization: `Bearer ${this.credentials.token}`,
            ...(this.sitesServiceToken ? { 'OAI-Sites-Authorization': `Bearer ${this.sitesServiceToken}` } : {}) },
        });
        if (!response.ok || response.headers.get('content-type')?.split(';')[0].trim() !== 'text/event-stream' || !response.body) {
          await response.body?.cancel();
          throw new Error('Wake stream unavailable.');
        }
        this.wake(); // An exchange also picks up jobs queued while the stream was disconnected.
        let pending = '', wakeEvent = false;
        for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
          pending += chunk;
          let newline;
          while ((newline = pending.indexOf('\n')) >= 0) {
            const line = pending.slice(0, newline).replace(/\r$/, '');
            pending = pending.slice(newline + 1);
            if (!line) {
              if (wakeEvent) this.wake();
              wakeEvent = false;
            } else if (line.startsWith('event:')) wakeEvent = line.slice(6).trim() === 'wake';
          }
          if (pending.length > 8192) throw new Error('Invalid wake stream.');
          retryMs = 1000;
        }
      } catch {
        // The authenticated exchange continues polling even on servers without a wake stream.
      }
      await sleep(retryMs, undefined, { signal }).catch(() => {});
      retryMs = Math.min(60000, retryMs * 2);
    }
  }
  stop() { this.stopped = true; this.abort?.abort(); this.ha.stop(); }
  async run() {
    this.abort = new AbortController(); let failures = 0;
    let ocr, archive, wakeStream, stateTimer;
    try {
      await this.pair();
      if (this.stopped) return;
      await this.restoreArchive();
      if (this.stopped) return;
      this.ha.onArchiveInterrupted = batches => {
        void this.queueArchive(batches).catch(() => this.log('Interrupted device archive changes could not be saved.'));
      };
      this.ha.onPowerStateChange = () => {
        // A group of lights can report many changes together. Upload one current snapshot.
        stateTimer ??= setTimeout(() => { stateTimer = undefined; this.wake(); }, 40);
      };
      this.ha.start();
      archive = this.runArchive(this.abort.signal);
      wakeStream = this.listenForWork(this.abort.signal);
      this.log('Connector running. The Home Assistant credential stays inside this add-on.');
      if (/^[\x21-\x7e]{32,}$/.test(this.ocrToken)) ocr = runConnectorOcr(this, this.ocrToken, this.abort.signal);
      while (!this.stopped) {
        this.wakePending = false;
        let delay;
        try { delay = await this.exchange(); failures = 0; }
        catch (error) {
          if (this.stopped) break;
          if (error.permanent) throw error;
          if (error.status === 401 || error.status === 403) throw new Error('Connector access was revoked or denied. Generate a new pairing code in TwinDeck, update Configuration, and restart.');
          delay = Math.min(60000, 2000 * 2 ** Math.min(failures++, 5));
          this.log('TwinDeck is unavailable. Reconnecting automatically.');
        }
        if (!failures && (this.wakePending || delay === 0)) continue;
        this.idle = new AbortController();
        const signal = failures ? this.abort.signal : AbortSignal.any([this.abort.signal, this.idle.signal]);
        await sleep(delay, undefined, { signal }).catch(() => {});
        this.idle = undefined;
      }
    } finally {
      this.abort.abort(); this.ha.stop();
      clearTimeout(stateTimer);
      await Promise.all([ocr,archive,wakeStream]);
      await this.archiveSave.catch(() => {});
    }
  }
}

async function main() {
  const dataDirectory = process.env.TWINDECK_DATA_DIR || '/data';
  let options;
  try { options = JSON.parse(await readFile(join(dataDirectory, 'options.json'), 'utf8')); } catch { throw new Error('Cannot read add-on Configuration. Save the URL and pairing code, then restart.'); }
  const origin = cloudOrigin(options.twindeck_url);
  if (!process.env.SUPERVISOR_TOKEN) throw new Error('Supervisor did not provide a Home Assistant API credential.');
  const ha = new HomeAssistant({ token: process.env.SUPERVISOR_TOKEN });
  const connector = new Connector({ origin, pairingCode: options.pairing_code?.trim(), sitesServiceToken: options.sites_service_token?.trim(),
    ocrToken: options.ocr_token?.trim(), homeAssistant: ha, dataDirectory });
  process.once('SIGTERM', () => connector.stop()); process.once('SIGINT', () => connector.stop());
  await connector.run();
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error instanceof Error ? error.message : 'Connector could not start.'); process.exitCode = 1; });
}
