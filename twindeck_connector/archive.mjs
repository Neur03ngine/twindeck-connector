const entityPattern = /^[a-z_]+\.[a-z0-9_]+$/;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const operationalStates = new Set((
  'on off unknown unavailable open closed opening closing locked unlocked locking unlocking jammed ' +
  'playing paused idle standby buffering active inactive ready running stopped starting stopping finished complete completed ' +
  'heat cool heat_cool fan_only dry auto heating cooling drying fan defrosting preheating ' +
  'armed_home armed_away armed_night armed_vacation armed_custom_bypass disarmed arming disarming pending triggered ' +
  'home not_home docked cleaning returning error recording streaming detected clear normal charging discharging ' +
  'washing rinsing spinning drying draining filling delayed scheduled waiting eco comfort boost away sleep ' +
  'low medium mid high max min quiet silent turbo diffuse focus vertical horizontal both up down left right center middle ' +
  'cotton cottons eco_40 eco_40_60 delicates wool synthetics intensive rinse spin quick express prewash ' +
  'single double triple hold release long_press short_press initial_press short_release long_release repeat ' +
  'mowing returning_to_dock parked starting cleaning paused unavailable stopped emergency stop ' +
  'idle_armed idle_disarmed scheduled charging_error charging_complete in_use update_available'
).split(' '));
const numericFields = new Set(('current_temperature temperature target_temperature target_temp_low target_temp_high ' +
  'current_humidity humidity brightness color_temp_kelvin battery_level battery floor_temperature measured_temperature ' +
  'local_temperature target_temp remaining_time_minutes remaining_minutes current_position position volume_level').split(' '));
// Preserve only the chosen entry from a declared vocabulary. Keeping its singleton
// list lets the cloud reapply exactly the same filter before storage.
const choiceField = {
  hvac_action: null, hvac_mode: 'hvac_modes', fan_mode: 'fan_modes', preset_mode: 'preset_modes',
  swing_mode: 'swing_modes', swing_horizontal_mode: 'swing_horizontal_modes',
  run_state: 'options', process_state: 'options', current_course: 'options', course: 'options', cycle: 'options',
  action: 'event_types', event_type: 'event_types',
};
const units = new Set(['°C','°F','K','%','W','kW','MW','Wh','kWh','MWh','V','mV','A','mA','Hz','Pa','hPa','kPa',
  'bar','mbar','ppm','ppb','μg/m³','µg/m³','mg/m³','m³','L','L/min','m³/h','lx','lm','dB','dBm','s','min','h','ms','km/h','m/s','mm','cm','m']);
const numericState = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i;
const isTimestamp = value => typeof value === 'string' && timestampPattern.test(value) && Number.isFinite(Date.parse(value));
const sensitive = /(?:^|[^a-z0-9])(?:pin|pincode|code|deurcode|slotcode|toegangscode|alarmcode|sleutelcode|beveiligingscode|wachtwoord|geheim|otp|totp|passcode|password|passphrase|secret|token|key|latitude|longitude|gps|coordinates|coordinaten|breedtegraad|lengtegraad|location|locatie|address|adres|ssid|bssid|imei|imsi|phone|telefoon|telefoonnummer|email|postcode)(?:$|[^a-z0-9])/i;
export function archiveSensitiveIdentifier(value) {
  return typeof value === 'string' && sensitive.test(value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/([a-z])([A-Z])/g, '$1_$2'));
}
const timestampMicros = value => Date.parse(value) * 1000 + Number(((/\.(\d+)/.exec(value)?.[1] || '') + '000000').slice(3, 6));
const programCode = /^(?:BSH\.Common|(?:Dishcare|LaundryCare|Cooking|ConsumerProducts|Refrigeration|Floorcare|ClimateControl)\.[A-Za-z]+)\.(?:Program|EnumType|Event|Status|Setting|Option)(?:\.[A-Za-z][A-Za-z0-9_]{0,39}){1,5}$/;
const buttonAction = /^(?:button_[1-9]_)?(?:single|double|triple|long|short|initial|up|down|left|right|brightness|rotate)(?:_(?:press|pressed|release|released|click|hold|repeat|move|step|up|down|left|right|stop|[1-9])){0,3}$/;
function archiveChoice(value, choices, key, safe) {
  if (typeof value !== 'string' || !value.length || value.length > 128 || archiveSensitiveIdentifier(value)) return null;
  if (operationalStates.has(value.toLowerCase())) return value.toLowerCase();
  if (programCode.test(value) || buttonAction.test(value)) return value;
  // Accept an integration's own short enumerated identifiers. Free-text values,
  // URLs, email, coordinates, long numeric identifiers and opaque hex stay out.
  if (!key || !Array.isArray(choices) || choices.length > 512 || !choices.includes(value)
    || !/^[a-z][a-z0-9]*(?:[_-][a-z0-9]+){0,5}$/i.test(value) || value.length > 48 || /\d{4}|^[\da-f]{16,}$/i.test(value)) return null;
  safe[key] = [...new Set([...(safe[key] || []), value])];
  return value;
}

/** Restrict long-lived records to operational states and measurement attributes. */
export function sanitizeArchiveValue(entityId, rawState, attributes = {}) {
  if ([entityId, attributes?.device_class, attributes?.friendly_name].some(archiveSensitiveIdentifier)) {
    return { state: 'unknown', attributes: {} };
  }
  const domain = String(entityId).split('.')[0];
  const safe = {};
  let state = 'unknown';
  if (typeof rawState === 'string' && rawState.length <= 128) {
    if (['sensor','number','input_number','counter'].includes(domain) && rawState.length <= 64 && numericState.test(rawState) && Number.isFinite(Number(rawState))) state = rawState;
    else if (['event','button','input_button','date','datetime','sensor'].includes(domain) && isTimestamp(rawState)) state = rawState;
    else {
      const key = ['sensor','select','input_select'].includes(domain) ? 'options' : null;
      state = archiveChoice(rawState, attributes?.options, key, safe) ?? 'unknown';
    }
  }
  for (const [key, value] of Object.entries(attributes || {})) {
    if (numericFields.has(key) && typeof value === 'number' && Number.isFinite(value)) safe[key] = value;
    else if (Object.hasOwn(choiceField, key)) {
      const options = choiceField[key];
      const chosen = archiveChoice(value, options ? attributes?.[options] : null, options, safe);
      if (chosen !== null) safe[key] = chosen;
    }
    else if ((key === 'unit_of_measurement' || key === 'temperature_unit') && units.has(value)) safe[key] = value;
    else if (key === 'rgb_color' && Array.isArray(value) && value.length === 3 && value.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) safe[key] = value;
  }
  return { state, attributes: safe };
}

/** The only new cloud-initiated HA read is a finite Recorder window for one entity. */
// A narrow read-only alternative to archive replay for device energy estimates.
// Only these domains can return their on/off state and light brightness.
export function usageHistoryRequest(path, now = Date.now()) {
  if (typeof path !== 'string' || path.length > 350) return null;
  const m = /^\/twindeck\/energy\/usage\/((?:light|switch|fan|media_player|input_boolean)\.[a-z0-9_]+)\/([\dTZ.:-]+)\/([\dTZ.:-]+)$/.exec(path);
  if (!m || m[1].length > 250 || archiveSensitiveIdentifier(m[1])) return null;
  const [, id, start, end] = m;
  if (Date.parse(end) > now + 60000) return null;
  const recorder = '/history/period/' + start + '?filter_entity_id=' + id + '&end_time=' + end + '&significant_changes_only=0';
  return archiveHistoryRequest(recorder) === id ? { id, recorder } : null;
}

export function archiveHistoryRequest(path) {
  if (typeof path !== 'string' || path.length > 600) return null;
  const match = /^\/history\/period\/([\dATZ.%:-]+)\?filter_entity_id=([a-z_]+\.[a-z0-9_]+)&end_time=([\dATZ.%:-]+)&significant_changes_only=0$/.exec(path);
  if (!match) return null;
  try {
    const [first, last] = [match[1], match[3]].map(decodeURIComponent);
    if (![first,last].every(s => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s) && new Date(s).toISOString() === s)) return null;
    const length = Date.parse(last) - Date.parse(first);
    return length > 0 && length <= 7 * 86400000 ? match[2] : null;
  } catch { return null; }
}

const maxBatchBytes = 195000, maxEvents = 1000;
const stateValue = entry => entry ? sanitizeArchiveValue(entry.entity_id, entry.state, entry.attributes) : { state: null, attributes: {} };

function packSlices(slices, startMs, endMs, observationsOnly = false) {
  const batches = [];
  let batch, size = 0, count = 0;
  for (const slice of slices) {
    const sliceBytes = Buffer.byteLength(JSON.stringify(slice)) + 1;
    if (!batch || batch.entities.length === 500 || size + sliceBytes > maxBatchBytes || count + slice.events.length > maxEvents) {
      batch = { id: crypto.randomUUID(), startMs, endMs, ...(observationsOnly ? { observationsOnly: true } : {}), entities: [] };
      batches.push(batch); size = 160; count = 0;
    }
    batch.entities.push(slice); size += sliceBytes; count += slice.events.length;
  }
  return batches;
}
function packObservations(slices) {
  let start = Infinity, end = -Infinity;
  for (const slice of slices) {
    start = Math.min(start, Date.parse(slice.events[0].at));
    end = Math.max(end, Date.parse(slice.events.at(-1).at) + 1);
  }
  return packSlices(slices, start, end, true);
}

/** One uninterrupted authenticated HA WebSocket session. Timestamp gaps are explicit. */
export class ArchiveStream {
  constructor() { this.ids = new Set(); this.session = null; }
  configure(ids, states) {
    if (!Array.isArray(ids) || ids.length > 10000 || ids.some(id => typeof id !== 'string' || id.length > 250 || !entityPattern.test(id))) ids = [];
    const next = new Set(ids);
    if (next.size === this.ids.size && [...next].every(id => this.ids.has(id))) return [];
    const interrupted = this.interrupt();
    this.ids = next;
    this.reset(states);
    return interrupted;
  }
  reset(states) {
    this.session = states && this.ids.size ? { start: null, eventBytes: 0, rows: new Map([...this.ids].map(id => [id, {
      initial: stateValue(states.get(id)), events: [], lastAt: '', eventBytes: 0, overflow: false,
    }])) } : null;
  }
  interrupt() {
    const slices = [];
    for (const [entity_id, row] of this.session?.rows || []) {
      if (!row.events.length) continue;
      slices.push({ entity_id, initial_state: null, events: row.events });
    }
    this.reset(null);
    // No closing HA clock/pong barrier survived. Preserve the received changes
    // and explicitly withhold any claim about the intervening elapsed time.
    return packObservations(slices);
  }
  change(change, firedAt) {
    const row = this.session?.rows.get(change.entity_id);
    if (!row || row.overflow) return;
    const { new_state: next, old_state: previous } = change;
    const at = next?.last_updated || firedAt;
    if (!isTimestamp(at) || (this.session.start !== null && Date.parse(at) < this.session.start)
      || (row.lastAt && timestampMicros(row.lastAt) >= timestampMicros(at))) { row.overflow = true; return; }
    const value = next ? stateValue(next) : { state: 'unavailable', attributes: {} };
    const event = { at, ...value, previous_state: previous ? stateValue(previous).state : null, changed: !next || !previous || previous.state !== next.state };
    const size = Buffer.byteLength(JSON.stringify(event)) + 1;
    if (row.events.length >= maxEvents || row.eventBytes + size > maxBatchBytes - 2500 || this.session.eventBytes + size > 16 * 1024 * 1024) {
      this.session.eventBytes -= row.eventBytes; row.eventBytes = 0;
      row.events = []; row.overflow = true; return;
    }
    row.events.push(event); row.lastAt = at; row.eventBytes += size; this.session.eventBytes += size;
  }
  async checkpoint(barrier, states) {
    const session = this.session;
    if (!session) return [];
    const endMs = await barrier();
    if (session !== this.session) return [];
    if (!Number.isSafeInteger(endMs) || (session.start !== null && endMs <= session.start)) {
      const observed = this.interrupt();
      this.reset(states); return observed;
    }
    const slices = [], observations = [];
    for (const [id, row] of session.rows) {
      if (row.overflow) {
        session.eventBytes -= row.eventBytes;
        // Rebuild the baseline at a later barrier. Events received while the
        // barrier was in flight can be newer than its source timestamp.
        session.rows.set(id, { initial: stateValue(states.get(id)), events: [], lastAt: '', eventBytes: 0, overflow: false, rebuilding: true });
        continue;
      }
      const events = row.events.filter(e => Date.parse(e.at) < endMs);
      if (session.start !== null && !row.rebuilding) {
        slices.push({ entity_id: id, initial_state: row.initial.state, initial_attributes: row.initial.attributes, events });
      } else if (events.length) {
        observations.push({ entity_id: id, initial_state: null, events });
      }
      if (events.length) { const last = events.at(-1); row.initial = { state: last.state, attributes: last.attributes }; }
      row.events = row.events.filter(e => Date.parse(e.at) >= endMs);
      session.eventBytes -= row.eventBytes;
      row.eventBytes = row.events.reduce((total, event) => total + Buffer.byteLength(JSON.stringify(event)) + 1, 0);
      session.eventBytes += row.eventBytes;
      row.rebuilding = false;
    }
    const batches = [...packObservations(observations), ...packSlices(slices, session.start, endMs)];
    session.start = endMs;
    return batches;
  }
}
