// Shared bounded DSL: the server and the LAN connector rebuild the same HA config.
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const weekdays = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
export const automationPowerDomains = {
  light: ['light'],
  climate: ['climate'],
  appliance: ['switch', 'input_boolean', 'fan', 'camera'],
  security: ['switch', 'input_boolean', 'camera', 'siren'],
};
const object = v => v && typeof v === 'object' && !Array.isArray(v);
function exact(v, keys) { if (!object(v) || Object.keys(v).some(k => !keys.includes(k))) throw new Error('Unsupported automation field.'); }
function ids(v, domains) {
  const pattern = new RegExp(`^(?:${domains.join('|')})\\.[a-z0-9_]{1,120}$`);
  if (!Array.isArray(v) || !v.length || v.length > 100 || v.some(id => typeof id !== 'string' || !pattern.test(id))) throw new Error('Select 1–100 supported entities.');
  return [...new Set(v)].sort();
}
const presetNames = ['away','normal','comfort','night'];
function calendarDate(value) {
  return typeof value === 'string' && /^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
}
function validateWeekly(input) {
  exact(input.trigger, ['type']);
  const w = input.weekly, heating = w?.group === 'heating';
  exact(w, heating ? ['group','presets','temperatureUnit','weeks','vacation'] : ['group','weeks','vacation']);
  if ((!heating && w.group !== 'lighting') || !object(w.weeks)) throw new Error('Invalid weekly schedule.');
  if (heating) {
    exact(w.presets, presetNames);
    if (!['°C','°F'].includes(w.temperatureUnit) || presetNames.some(key => !Number.isFinite(w.presets[key]))) throw new Error('Enter all four standard temperatures.');
  }
  if (w.vacation !== null) {
    exact(w.vacation, ['from','through']);
    if (!calendarDate(w.vacation.from) || !calendarDate(w.vacation.through) || w.vacation.from > w.vacation.through) throw new Error('Choose a valid vacation date range.');
  }
  if (!Array.isArray(input.actions) || input.actions.length !== 1) throw new Error('Select one weekly device group.');
  const [a] = input.actions, domain = heating ? 'climate' : 'light';
  exact(a, ['domain','operation','entityIds','selection']);
  exact(a.selection, ['mode']);
  if (a.domain !== domain || a.operation !== 'weekly' || a.selection.mode !== 'entities') throw new Error('Invalid weekly action.');
  const empty = !input.enabled && !w.vacation && !Object.keys(w.weeks).length;
  const entityIds = empty && Array.isArray(a.entityIds) && !a.entityIds.length ? [] : ids(a.entityIds, [domain]);
  if (Object.keys(w.weeks).some(id => !entityIds.includes(id)) || (!w.vacation && entityIds.some(id => !Object.hasOwn(w.weeks, id)))) throw new Error('Weekly targets do not match scheduled devices.');
  const weeks = {};
  for (const id of entityIds) {
    if (!Object.hasOwn(w.weeks, id)) continue;
    const week = w.weeks[id];
    if (!Array.isArray(week) || week.length !== 7 || !week.some(day => day?.length)) throw new Error('Add a time to the weekly schedule.');
    weeks[id] = week.map(day => {
      if (!Array.isArray(day) || day.length > 24) throw new Error('Schedule at most 24 changes per day.');
      const times = new Set();
      return day.map(entry => {
        exact(entry, ['time','value']);
        const { time, value } = entry;
        if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) || times.has(time)) throw new Error('Choose distinct, valid times for each day.');
        times.add(time);
        if (heating ? !presetNames.includes(value) : !['on','off'].includes(value) && !(Number.isInteger(value) && value >= 1 && value <= 100)) throw new Error('Invalid scheduled device setting.');
        return { time, value };
      }).sort((a,b) => a.time < b.time ? -1 : 1);
    });
  }
  const definition = { version: 1, name: input.name.trim(), enabled: input.enabled, timezone: input.timezone, trigger: { type: 'weekly' },
    weekly: { ...w, weeks }, actions: [{ domain, operation: 'weekly', selection: { mode: 'entities' }, entityIds }] };
  // PostgreSQL jsonb includes a space after commas and colons.
  const json = JSON.stringify(definition);
  if (new TextEncoder().encode(json).byteLength + (json.match(/[,:]/g)?.length || 0) > 60000) throw new Error('Weekly schedule is too large. Reduce the number of changes.');
  return definition;
}
export function validateAutomation(input) {
  const weekly = input?.trigger?.type === 'weekly';
  exact(input, ['version','name','enabled','timezone','trigger','actions', ...(weekly ? ['weekly'] : [])]);
  if (input.version !== 1 || typeof input.name !== 'string' || !input.name.trim() || input.name.length > 120 || /[\x00-\x1f\x7f]/.test(input.name) || typeof input.enabled !== 'boolean' || typeof input.timezone !== 'string' || input.timezone.length > 80) throw new Error('Invalid automation name, version or timezone.');
  try { new Intl.DateTimeFormat('en', { timeZone: input.timezone }); } catch { throw new Error('Choose a valid home timezone.'); }
  if (weekly) return validateWeekly(input);
  let trigger;
  if (input.trigger?.type === 'state') {
    exact(input.trigger, ['type','entityIds','from','to']);
    if (!['on','off'].includes(input.trigger.from) || !['on','off'].includes(input.trigger.to) || input.trigger.from === input.trigger.to) throw new Error('Choose a sensor state transition.');
    trigger = { type: 'state', entityIds: ids(input.trigger.entityIds, ['binary_sensor']), from: input.trigger.from, to: input.trigger.to };
  } else {
    exact(input.trigger, ['type','time','weekdays']);
    if (input.trigger.type !== 'schedule' || typeof input.trigger.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.trigger.time) || !Array.isArray(input.trigger.weekdays) || !input.trigger.weekdays.length || input.trigger.weekdays.length > 7 || input.trigger.weekdays.some(d => !weekdays.includes(d))) throw new Error('Choose a time and at least one weekday.');
    trigger = { type: 'schedule', time: input.trigger.time, weekdays: weekdays.filter(d => input.trigger.weekdays.includes(d)) };
  }
  if (!Array.isArray(input.actions) || !input.actions.length || input.actions.length > 10) throw new Error('Add 1–10 actions.');
  const actions = input.actions.map(a => {
    const setsTemperature = a?.operation === 'set_temperature';
    exact(a, setsTemperature ? ['domain','operation','entityIds','selection','temperature','temperatureUnit'] : ['domain','operation','entityIds','selection']);
    if (setsTemperature) {
      if (a.domain !== 'climate' || !Number.isFinite(a.temperature) || !['°C','°F'].includes(a.temperatureUnit)) throw new Error('Enter a valid thermostat target temperature.');
    } else if (typeof a.domain !== 'string' || !Object.hasOwn(automationPowerDomains, a.domain) || !['turn_on','turn_off'].includes(a.operation)) throw new Error('Unsupported automation action.');
    exact(a.selection, ['mode','roomKey']);
    if (!['entities','room','home'].includes(a.selection.mode) || (a.selection.mode === 'room' ? typeof a.selection.roomKey !== 'string' || !/^[a-f0-9]{64}$/.test(a.selection.roomKey) : a.selection.roomKey !== undefined)) throw new Error('Choose a valid action scope.');
    const action = { domain: a.domain, operation: a.operation, entityIds: ids(a.entityIds, automationPowerDomains[a.domain]), selection: a.selection.mode === 'room' ? { mode: 'room', roomKey: a.selection.roomKey } : { mode: a.selection.mode } };
    return setsTemperature ? { ...action, temperature: a.temperature, temperatureUnit: a.temperatureUnit } : action;
  });
  const definition = { version: 1, name: input.name.trim(), enabled: input.enabled, timezone: input.timezone, trigger, actions };
  if (new TextEncoder().encode(JSON.stringify(definition)).byteLength > 60000) throw new Error('Automation is too large. Reduce its targets or split it into separate rules.');
  return definition;
}
export function automationId(homeId, id) {
  if (!uuid.test(homeId) || !uuid.test(id)) throw new Error('Invalid home automation identity.');
  return `twindeck_auto_${homeId}_${id}`;
}
function compileActions(action) {
  const targets = new Map();
  for (const id of action.entityIds) {
    const domain = id.split('.')[0];
    if (!targets.has(domain)) targets.set(domain, []);
    targets.get(domain).push(id);
  }
  return Array.from(targets, ([domain, entityIds]) => ({ action: `${domain}.${action.operation}`, target: { entity_id: entityIds },
    ...(action.operation === 'set_temperature' ? { data: { temperature: action.temperature } } : {}) }));
}
// Monday-local minutes keep HA in charge of timezone and clock changes. Snapshot
// the minute once per run so slow service calls cannot change a later target.
function compileWeekly({ weekly: w, actions }) {
  if (!actions[0].entityIds.length) {
    // Keep saved presets and the existing HA identity when the last time is cleared.
    return { triggers: [{ trigger: 'homeassistant', event: 'start' }], conditions: [], actions: [{ stop: 'No scheduled changes' }] };
  }
  const heating = w.group === 'heating', vacation = w.vacation;
  const moments = new Set();
  const devices = actions[0].entityIds.map(entity => {
    const slots = [], levels = [];
    w.weeks[entity]?.forEach((entries, day) => {
      for (const { time, value } of entries) {
        const [hour, minute] = time.split(':').map(Number);
        const slot = day * 1440 + hour * 60 + minute;
        moments.add(slot);
        slots.push(slot);
        levels.push(heating ? w.presets[value] : value === 'off' ? 0 : value === 'on' ? -1 : value);
      }
    });
    return { entity, slots, levels };
  });
  const variables = {
    slot: '{{ now().weekday() * 1440 + now().hour * 60 + now().minute }}',
    away: vacation ? `{{ '${vacation.from}' <= now().date().isoformat() <= '${vacation.through}' }}` : false,
    resume: vacation
      ? `{{ trigger.platform == 'homeassistant' or (slot % 1440 == 0 and (now().date() - timedelta(days=1)).isoformat() == '${vacation.through}') }}`
      : "{{ trigger.platform == 'homeassistant' }}",
  };
  // On restart and return from vacation, look back through the previous week
  // if no change has yet occurred this week. Unscheduled devices stay untouched.
  const level = `{% set times = repeat.item.slots %}{% set index = (times | select('le', slot) | list | length) - 1 %}{{ ${heating ? w.presets.away : 0} if away else repeat.item.levels[index] }}`;
  const service = (action, data) => ({ action, continue_on_error: true, target: { entity_id: '{{ repeat.item.entity }}' }, ...(data ? { data } : {}) });
  const setLevel = heating
    ? service('climate.set_temperature', { temperature: '{{ level }}' })
    : { choose: [
      { conditions: '{{ level == 0 }}', sequence: [service('light.turn_off')] },
      { conditions: '{{ level > 0 }}', sequence: [service('light.turn_on', { brightness_pct: '{{ level }}' })] },
    ], default: [service('light.turn_on')] };
  const needsAway = heating ? "state_attr(repeat.item.entity, 'temperature') != " + w.presets.away : "is_state(repeat.item.entity, 'on')";
  return {
    triggers: [{ trigger: 'time_pattern', minutes: '*' }, { trigger: 'homeassistant', event: 'start' }],
    variables,
    conditions: [{ condition: 'template', value_template: `{{ resume or away or slot in [${Array.from(moments).join(',')}] }}` }],
    actions: [{ repeat: { for_each: devices, sequence: [{
      if: [{ condition: 'template', value_template: `{{ has_value(repeat.item.entity) and ((away and ${needsAway}) or (not away and repeat.item.slots and (resume or slot in repeat.item.slots))) }}` }],
      then: [{ variables: { level } }, setLevel],
    }] } }],
  };
}
export function compileAutomation(homeId, id, revision, input) {
  const definition = validateAutomation(input), haId = automationId(homeId, id);
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('Invalid automation revision.');
  const t = definition.trigger;
  const metadata = { id: haId, alias: `TwinDeck · ${definition.name}`, description: JSON.stringify({ twindeck: 2, homeId, automationId: id, revision, definition }), mode: 'single', initial_state: definition.enabled };
  if (definition.weekly) return { ...metadata, ...compileWeekly(definition) };
  return { ...metadata,
    triggers: t.type === 'state' ? [{ trigger: 'state', entity_id: t.entityIds, from: t.from, to: t.to }] : [{ trigger: 'time', at: `${t.time}:00` }],
    conditions: t.type === 'schedule' ? [{ condition: 'time', weekday: t.weekdays }] : [],
    actions: definition.actions.flatMap(compileActions) };
}
export function canonicalAutomation(value) {
  const canonical = v => Array.isArray(v) ? v.map(canonical) : object(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
  return JSON.stringify(canonical(value));
}
export async function automationFingerprint(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalAutomation(value)));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}
