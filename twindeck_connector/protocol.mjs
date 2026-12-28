import { compileAutomation } from './automations.mjs';
import { archiveHistoryRequest, usageHistoryRequest } from './archive.mjs';
import { cameraRequest, validateCameraJob } from './camera.mjs';
export const VERSION = 1;
export const MAX_RESPONSE_BYTES = 1500000;
const entityPattern = /^[a-z_]+\.[a-z0-9_]+$/;
const meterStatisticsPrefix = '/twindeck/energy/statistics/';
const meterSensorId = /^sensor\.[a-z0-9_]{1,243}$/;
const meterTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const attributes = new Set(['friendly_name','device_class','unit_of_measurement','state_class','last_reset','temperature_unit','current_temperature','temperature','target_temperature','target_temp_low','target_temp_high','current_humidity','humidity','hvac_modes','hvac_action','preset_mode','preset_modes','fan_mode','fan_modes','swing_mode','swing_modes','swing_horizontal_mode','swing_horizontal_modes','supported_features','min_temp','max_temp','target_temp_step','min','max','step','value','brightness','rgb_color','hs_color','xy_color','color_temp_kelvin','min_color_temp_kelvin','max_color_temp_kelvin','supported_color_modes','battery_level','battery','last_triggered','id','twindeck_schedule','floor_temperature','measured_temperature','local_temperature','target_temp','options','remaining_time','remain_time','remaining_time_minutes','remaining_minutes','time_remaining','finish_time','end_time','completion_time','run_state','current_course','course','cycle','process_state']);
export function sanitizeState(entity) {
  if (!entity || !entityPattern.test(entity.entity_id) || typeof entity.state !== 'string' || !entity.attributes || typeof entity.attributes !== 'object') throw new Error('Invalid Home Assistant state.');
  const safe = Object.fromEntries(Object.entries(entity.attributes).filter(([key]) => attributes.has(key)));
  if (Array.isArray(entity.attributes.entity_id) || entity.attributes.twindeck_group === true) safe.twindeck_group = true;
  return { entity_id: entity.entity_id, state: entity.state,
    attributes: safe,
    last_updated: entity.last_updated, last_changed: entity.last_changed, last_reported: entity.last_reported };
}
export function cloudOrigin(value, allowLoopback = false) {
  const url = new URL(value);
  if (url.protocol !== 'https:' && !(allowLoopback && url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))) throw new Error('TwinDeck URL must use HTTPS.');
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Use the TwinDeck website origin without a path.');
  return url.origin;
}
export async function boundedJson(response, limit = MAX_RESPONSE_BYTES) {
  if (!response.body) throw new Error('Empty response.');
  const reader = response.body.getReader(), chunks = []; let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('Response is too large.');
      chunks.push(value);
    }
  } catch (error) { void reader.cancel().catch(() => {}); throw error; }
  finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

export function meterStatisticsRequest(path, method) {
  if (method !== 'GET' || typeof path !== 'string' || !path.startsWith(meterStatisticsPrefix)) return null;
  const [ids, start, end, extra] = path.slice(meterStatisticsPrefix.length).split('/');
  if (!ids || !start || !end || extra !== undefined || !meterTimestamp.test(start) || !meterTimestamp.test(end)) return null;
  const entityIds = ids.split(',');
  if (entityIds.length > 2 || new Set(entityIds).size !== entityIds.length || !entityIds.every(id => meterSensorId.test(id))) return null;
  const startTime = Date.parse(start), endTime = Date.parse(end);
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime <= startTime || endTime - startTime > 368 * 86400000
    || new Date(startTime).toISOString() !== start || new Date(endTime).toISOString() !== end) return null;
  return { entityIds, start, end };
}

export function allowedRequest(path, method, now = Date.now()) {
  if (typeof path !== 'string') return false;
  if (cameraRequest(path, method)) return true;
  if (meterStatisticsRequest(path, method)) return true;
  if (method === 'GET' && usageHistoryRequest(path, now)) return true;
  if (method === 'GET' && archiveHistoryRequest(path)) return true;
  if (method === 'GET' && /^\/config\/automation\/config\/twindeck_auto_[a-f0-9-]{36}_[a-f0-9-]{36}$/.test(path)) return true;
  if (method === 'GET' && (/^\/(config|states)$/.test(path) || /^\/states\/[a-z_]+\.[a-z0-9_]+$/.test(path))) return true;
  if (method === 'GET' && /^\/history\/period\/[0-9TZ:%.+-]+\?filter_entity_id=(climate|sensor|number|input_number)\.[a-z0-9_]+&end_time=[0-9TZ:%.+-]+$/.test(path)) return true;
  if (method === 'POST' && /^\/services\/(light|switch|fan|camera|input_boolean|automation)\/turn_(on|off)$/.test(path)) return true;
  if (method === 'POST' && /^\/services\/climate\/(set_temperature|set_hvac_mode|set_preset_mode|set_fan_mode|set_swing_mode|set_swing_horizontal_mode|turn_on|turn_off)$/.test(path)) return true;
  if (method === 'POST' && /^\/services\/media_player\/(turn_on|turn_off|volume_up|volume_down)$/.test(path)) return true;
  if (method === 'POST' && /^\/services\/(number|input_number)\/set_value$/.test(path)) return true;
  if (method === 'POST' && /^\/services\/(select|input_select)\/select_option$/.test(path)) return true;
  if (method === 'POST' && /^\/services\/(button|input_button)\/press$/.test(path)) return true;
  return ['POST', 'DELETE'].includes(method) && /^\/config\/automation\/config\/twindeck_[a-zA-Z0-9_-]+$/.test(path);
}
function targets(value, domain) {
  const ids = Array.isArray(value) ? value : [value];
  if (!ids.length || ids.length > 100 || ids.some(id => typeof id !== 'string' || !new RegExp(`^${domain}\\.[a-z0-9_]+$`).test(id))) throw new Error('Invalid service target.');
  return ids;
}
/** Independently constrain cloud commands before they enter the local administrator API. */
export function validateJob(job, now = Date.now()) {
  if (!job || typeof job.id !== 'string' || !/^[a-f0-9-]{36}$/.test(job.id) || !Number.isFinite(job.expiresAt) || job.expiresAt <= now || job.expiresAt > now + 30000 || !allowedRequest(job.path, job.method, now)) throw new Error('Unsupported or expired connector job.');
  if (job.method === 'GET' || job.method === 'DELETE') {
    if (job.body !== undefined) throw new Error('Unexpected request body.');
    const meterStatistics = meterStatisticsRequest(job.path, job.method);
    if (meterStatistics && Date.parse(meterStatistics.end) > now + 60000) throw new Error('Invalid meter-statistics date.');
    return job;
  }
  if (!job.body || typeof job.body !== 'object' || Array.isArray(job.body)) throw new Error('Invalid service body.');
  const camera = cameraRequest(job.path, job.method);
  if (camera) {
    validateCameraJob(job.body, camera.action);
    return job;
  }
  const service = job.path.match(/^\/services\/([a-z_]+)\/([a-z_]+)$/);
  if (service) {
    const [, domain, action] = service;
    if (domain === 'media_player' && (typeof job.body.entity_id !== 'string' || job.body.entity_id.length > 128)) throw new Error('Invalid media player target.');
    targets(job.body.entity_id, domain);
    const permitted = domain === 'light' ? ['entity_id','brightness','rgb_color','color_temp_kelvin'] : domain === 'climate' ? ['entity_id','temperature','target_temp_low','target_temp_high','hvac_mode','preset_mode','fan_mode','swing_mode','swing_horizontal_mode'] : ['number','input_number'].includes(domain) ? ['entity_id','value'] : ['select','input_select'].includes(domain) ? ['entity_id','option'] : ['entity_id'];
    if (Object.keys(job.body).some(key => !permitted.includes(key))) throw new Error('Unsupported service field.');
    for (const key of ['temperature','target_temp_low','target_temp_high','value','brightness','color_temp_kelvin']) {
      if (job.body[key] !== undefined && (typeof job.body[key] !== 'number' || !Number.isFinite(job.body[key]))) throw new Error('Invalid numeric service value.');
    }
    if (job.body.brightness !== undefined && (!Number.isInteger(job.body.brightness) || job.body.brightness < 0 || job.body.brightness > 255)) throw new Error('Invalid brightness.');
    if (job.body.color_temp_kelvin !== undefined && (!Number.isInteger(job.body.color_temp_kelvin) || job.body.color_temp_kelvin < 1000 || job.body.color_temp_kelvin > 40000)) throw new Error('Invalid color temperature.');
    if (job.body.rgb_color !== undefined && (!Array.isArray(job.body.rgb_color) || job.body.rgb_color.length !== 3 || job.body.rgb_color.some(v => !Number.isInteger(v) || v < 0 || v > 255))) throw new Error('Invalid RGB color.');
    for (const key of ['hvac_mode','preset_mode','fan_mode','swing_mode','swing_horizontal_mode']) if (job.body[key] !== undefined && (typeof job.body[key] !== 'string' || job.body[key].length > 128)) throw new Error('Invalid climate mode.');
    if (job.body.option !== undefined && (typeof job.body.option !== 'string' || job.body.option.length > 4096)) throw new Error('Invalid appliance option.');
    const required = { select_option: 'option', set_value: 'value', set_hvac_mode: 'hvac_mode', set_preset_mode: 'preset_mode', set_fan_mode: 'fan_mode', set_swing_mode: 'swing_mode', set_swing_horizontal_mode: 'swing_horizontal_mode' }[action];
    if (required && job.body[required] === undefined) throw new Error('Missing service value.');
    return job;
  }
  // Never trust cloud-supplied YAML/actions. Rebuild bounded definitions locally.
  const id = job.path.split('/').at(-1), description = JSON.parse(job.body.description);
  if (description.twindeck === 2) {
    const body = compileAutomation(description.homeId, description.automationId, description.revision, description.definition);
    if (body.id !== id) throw new Error('Automation identity mismatch.');
    return { ...job, body };
  }
  if (description.twindeck !== 1 || !['turn_on','turn_off'].includes(description.action) || !Number.isFinite(Date.parse(description.dueAt)) || Date.parse(description.dueAt) < now || Date.parse(description.dueAt) > now + 7 * 86400000 + 60000) throw new Error('Invalid light timer.');
  targets(description.entityIds, 'light');
  const dueAt = new Date(description.dueAt).toISOString();
  return { ...job, body: { id, alias: `TwinDeck timer ${id}`, description: JSON.stringify({ twindeck: 1, entityIds: description.entityIds, action: description.action, dueAt }), mode: 'single',
    triggers: [{ trigger: 'template', value_template: `{{ now() >= as_datetime('${dueAt}') }}` }, { trigger: 'homeassistant', event: 'start' }],
    conditions: [{ condition: 'template', value_template: `{{ now() >= as_datetime('${dueAt}') and now().timestamp() < as_timestamp('${dueAt}') + 300 and this.attributes.last_triggered == none }}` }],
    actions: [{ action: 'automation.turn_off', target: { entity_id: '{{ this.entity_id }}' }, data: { stop_actions: false } }, { action: `light.${description.action}`, target: { entity_id: description.entityIds } }] } };
}
