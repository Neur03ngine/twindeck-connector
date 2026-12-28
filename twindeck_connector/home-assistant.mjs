import { boundedJson, sanitizeState } from './protocol.mjs';
import { ArchiveStream } from './archive.mjs';
import { CameraViewers } from './camera.mjs';

export class HomeAssistant {
  constructor({ token, restUrl = 'http://supervisor/core/api', socketUrl = 'ws://supervisor/core/websocket', fetcher = fetch, socketFactory = url => new WebSocket(url) }) {
    this.token = token; this.restUrl = restUrl; this.socketUrl = socketUrl; this.fetcher = fetcher; this.socketFactory = socketFactory;
    this.connected = false; this.stopped = true; this.sequence = 0; this.pending = new Map(); this.states = new Map();
    this.archive = new ArchiveStream();
    this.cameraViewers = new CameraViewers({ url: socketUrl, token, socketFactory });
    this.discovery = { areas: [], registryEntities: [], registryDevices: [] }; this.temperatureUnit = '°C'; this.timezone = 'UTC';
  }
  async request(path, method = 'GET', body) {
    const response = await this.fetcher(`${this.restUrl}${path}`, { method, redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok) { const error = new Error(`Home Assistant returned HTTP ${response.status}.`); error.status = response.status; throw error; }
    if (response.status === 204) return null;
    return boundedJson(response);
  }
  snapshot() { return { connected: this.connected, entities: [...this.states.values()], discovery: this.discovery, temperatureUnit: this.temperatureUnit, timezone: this.timezone }; }
  configureArchive(ids) {
    const interrupted = this.archive.configure(ids, this.connected ? this.states : null);
    if (interrupted.length) this.onArchiveInterrupted?.(interrupted);
  }
  async archiveCheckpoint() {
    return this.archive.checkpoint(async () => {
      // Ask HA for its own time; the add-on and cloud clocks can both differ.
      // A subsequent pong fences older messages on this same subscription.
      const seconds = await this.request('/template', 'POST', { template: '{{ as_timestamp(now()) }}' });
      if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) throw new Error('Home Assistant clock unavailable.');
      await this.rpc('ping');
      return Math.floor(seconds * 1000);
    }, this.states);
  }
  start() { this.stop(); this.stopped = false; this.open(); }
  stop() { this.stopped = true; clearTimeout(this.reconnect); clearTimeout(this.watchdog); clearTimeout(this.registryTimer); clearInterval(this.heartbeat); this.disconnect(); }
  disconnect() {
    this.cameraViewers.closeAll();
    const interrupted = this.archive.interrupt();
    if (interrupted.length) this.onArchiveInterrupted?.(interrupted);
    clearTimeout(this.registryTimer); clearInterval(this.inventoryTimer);
    this.registryRefresh = undefined; this.registryDirty = false;
    this.connected = false; const socket = this.socket; this.socket = undefined; socket?.close();
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('Home Assistant disconnected.')); } this.pending.clear();
  }
  rpc(type, extra = {}) {
    return new Promise((resolve, reject) => {
      if (this.socket?.readyState !== 1) { reject(new Error('Home Assistant socket is closed.')); return; }
      const id = ++this.sequence, timer = setTimeout(() => { this.pending.delete(id); reject(new Error('Home Assistant request timed out.')); }, 12000);
      this.pending.set(id, { resolve, reject, timer }); this.socket.send(JSON.stringify({ id, type, ...extra }));
    });
  }
  refreshRegistries(socket) {
    if (this.socket !== socket) return Promise.resolve();
    this.registryDirty = true;
    if (this.registryRefresh) return this.registryRefresh;
    const pending = (async () => {
      while (this.registryDirty && this.socket === socket) {
        this.registryDirty = false;
        await this.registries(socket);
      }
    })().finally(() => { if (this.registryRefresh === pending) this.registryRefresh = undefined; });
    this.registryRefresh = pending;
    return pending;
  }
  async registries(socket) {
    const [areas, entities, devices, floors, labels] = await Promise.all([
      ...['config/area_registry/list','config/entity_registry/list','config/device_registry/list'].map(type => this.rpc(type)),
      this.rpc('config/floor_registry/list').catch(() => []),
      this.rpc('config/label_registry/list').catch(() => []),
    ]);
    const pick = (value, keys) => Object.fromEntries(keys.filter(key => value[key] !== undefined && value[key] !== null).map(key => [key, value[key]]));
    if (this.socket !== socket) return;
    this.discovery = {
      areas: areas.map(area => pick(area, ['area_id','name','floor_id'])),
      floors: (floors || []).map(floor => pick(floor, ['floor_id','name'])),
      labels: (labels || []).map(label => pick(label, ['label_id','name'])),
      registryEntities: entities.map(entity => pick(entity, ['entity_id','device_id','area_id','disabled_by','labels'])),
      registryDevices: devices.map(device => pick(device, ['id','area_id','name','name_by_user','manufacturer','model','model_id','labels'])),
    };
  }
  async initialize(socket) {
    this.buffer = [];
    await this.rpc('subscribe_events', { event_type: 'state_changed' });
    const states = await this.rpc('get_states');
    if (this.socket !== socket) return;
    this.states = new Map(states.map(entity => { const state = sanitizeState(entity); return [state.entity_id, state]; }));
    for (const event of this.buffer) this.change(event.data, event.time_fired); this.buffer = null;
    for (const event_type of ['area_registry_updated','entity_registry_updated','device_registry_updated','floor_registry_updated','label_registry_updated']) await this.rpc('subscribe_events', { event_type });
    await this.refreshRegistries(socket);
    const config = await this.request('/config');
    this.temperatureUnit = config.unit_system?.temperature === '°F' ? '°F' : '°C'; this.timezone = config.time_zone || 'UTC';
    if (this.socket !== socket) return;
    this.connected = true; this.attempt = 0; clearTimeout(this.watchdog);
    this.archive.reset(this.states);
    this.heartbeat = setInterval(() => void this.rpc('ping').catch(() => socket.close()), 15000);
    // Confirm inventory even when a registry event was missed.
    this.inventoryTimer = setInterval(() => void this.refreshRegistries(socket).catch(() => socket.close()), 30000);
  }
  change(change, firedAt) {
    this.archive.change(change, firedAt);
    if (change.new_state) this.states.set(change.entity_id, sanitizeState(change.new_state));
    else this.states.delete(change.entity_id);
    if (this.connected && /^(light|switch|input_boolean)\./.test(change.entity_id)) this.onPowerStateChange?.();
  }
  open() {
    if (this.stopped) return;
    let socket;
    try { socket = this.socketFactory(this.socketUrl); }
    catch { this.retry(); return; }
    this.socket = socket;
    this.watchdog = setTimeout(() => socket.close(), 30000);
    socket.onmessage = event => {
      if (this.socket !== socket || this.stopped) return;
      try {
        const message = JSON.parse(String(event.data));
        if (message.type === 'auth_required') socket.send(JSON.stringify({ type: 'auth', access_token: this.token }));
        else if (message.type === 'auth_ok') void this.initialize(socket).catch(() => socket.close());
        else if (message.type === 'auth_invalid') socket.close();
        else if (message.type === 'result' || message.type === 'pong') {
          const pending = this.pending.get(message.id); if (!pending) return;
          clearTimeout(pending.timer); this.pending.delete(message.id);
          if (message.success === false) pending.reject(new Error('Home Assistant refused a registry request.')); else pending.resolve(message.result);
        } else if (message.type === 'event') {
          if (message.event?.event_type === 'state_changed') {
            if (this.buffer) this.buffer.push(message.event); else this.change(message.event.data, message.event.time_fired);
          } else if (String(message.event?.event_type).endsWith('_registry_updated')) {
            clearTimeout(this.registryTimer); this.registryTimer = setTimeout(() => void this.refreshRegistries(socket).catch(() => socket.close()), 1000);
          }
        }
      } catch { socket.close(); }
    };
    socket.onerror = () => socket.close();
    socket.onclose = () => { if (this.socket === socket) { clearTimeout(this.watchdog); clearInterval(this.heartbeat); this.disconnect(); this.retry(); } };
  }
  retry() { if (!this.stopped) this.reconnect = setTimeout(() => this.open(), Math.min(30000, 1000 * 2 ** Math.min(this.attempt = (this.attempt || 0) + 1, 5))); }
}
