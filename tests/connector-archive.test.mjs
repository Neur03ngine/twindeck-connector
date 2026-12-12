import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArchiveStream, archiveHistoryRequest, sanitizeArchiveValue } from '../twindeck_connector/archive.mjs';
import { Connector } from '../twindeck_connector/connector.mjs';
import { HomeAssistant } from '../twindeck_connector/home-assistant.mjs';

const id = 'binary_sensor.front_door';
const base = Date.parse('2026-11-01T00:00:00Z');
const state = (id, value, at) => ({ entity_id: id, state: value, attributes: {}, last_updated: at });
const source = new Map([[id,state(id, 'off')], ['light.private',state('light.private','on')]]);
const barrier = seconds => async () => base + seconds * 1000;
const change = (at, previous, next) => ({ entity_id: id, old_state: state(id, previous), new_state: state(id,next,at) });
test('live coverage preserves quick openings, same-millisecond order and the boundary baseline', async () => {
  const stream = new ArchiveStream();
  stream.configure([id], source);
  assert.deepEqual(await stream.checkpoint(barrier(0), source), []);
  stream.change(change('2026-11-01T00:00:00.125010Z', 'off', 'on'));
  stream.change(change('2026-11-01T00:00:00.125510Z', 'on', 'off'));
  stream.change(change('2026-11-01T00:01:00.000000Z', 'off', 'on'));
  const first = (await stream.checkpoint(barrier(60), source))[0];
  assert.equal(first.entities.length, 1);
  assert.equal(first.entities[0].initial_state, 'off');
  assert.deepEqual(first.entities[0].events.map(e => [e.previous_state,e.state]), [['off','on'],['on','off']]);
  const second = (await stream.checkpoint(barrier(120), source))[0];
  assert.equal(second.entities[0].initial_state, 'off');
  assert.equal(second.entities[0].events[0].at, '2026-11-01T00:01:00.000000Z');
  stream.reset(null);
  stream.reset(source);
  assert.deepEqual(await stream.checkpoint(barrier(300), source), []);
  assert.equal((await stream.checkpoint(barrier(360), source))[0].startMs, base + 300000);
});
test('a lost or duplicate timestamp leaves a gap', async () => {
  const stream = new ArchiveStream();
  stream.configure([id], source);
  await stream.checkpoint(barrier(0), source);
  stream.change(change('2026-11-01T00:00:00.125011Z','off','on'));
  stream.change(change('2026-11-01T00:00:00.125010Z','on','off'));
  assert.deepEqual(await stream.checkpoint(barrier(60), source), []);
});
test('archive data retains measurements and rejects credentials, free text and location', () => {
  assert.deepEqual(sanitizeArchiveValue('sensor.temperature', '-2.15', { unit_of_measurement:'°C',latitude:52,token:'secret' }), { state:'-2.15',attributes:{unit_of_measurement:'°C'} });
  assert.equal(sanitizeArchiveValue('sensor.door_pin','2134').state, 'unknown');
  assert.equal(sanitizeArchiveValue('input_number.toegangscode','6482').state, 'unknown');
  assert.equal(sanitizeArchiveValue('sensor.slot','6482',{friendly_name:'Deurcode'}).state, 'unknown');
  assert.equal(sanitizeArchiveValue('sensor.distance','123',{device_class:'latitude'}).state, 'unknown');
  assert.equal(sanitizeArchiveValue('input_text.entry', 'private household text').state, 'unknown');
  assert.deepEqual(sanitizeArchiveValue('light.stairs','on',{brightness:234,rgb_color:[1,2,3],media_title:'name'}), { state:'on',attributes:{brightness:234,rgb_color:[1,2,3]} });
});
test('chooses operational appliance, HVAC and event values and preserves them through cloud sanitization', () => {
  const samples = [
    ['select.wasprogramma','LaundryCare.Washer.Program.EasyCare',{options:['secret','LaundryCare.Washer.Program.EasyCare']},{}],
    ['sensor.dishwasher','BSH.Common.EnumType.OperationState.Run',{current_course:'Dishcare.Dishwasher.Program.Eco50'},{current_course:'Dishcare.Dishwasher.Program.Eco50'}],
    ['input_select.washer_program','mixed_load',{options:['custom_personal_note','mixed_load']},{options:['mixed_load']}],
    ['sensor.appliance','washing',{current_course:'cotton',run_state:'rinsing',course:'free text to avoid'},{current_course:'cotton',run_state:'rinsing'}],
    ['climate.airco','cool',{fan_mode:'high',swing_mode:'vertical',swing_horizontal_mode:'wide_angle',swing_horizontal_modes:['wide_angle','invalid free text']},
      {fan_mode:'high',swing_mode:'vertical',swing_horizontal_mode:'wide_angle',swing_horizontal_modes:['wide_angle']}],
    ['event.wall_remote','2026-11-01T00:00:00.125Z',{event_type:'button_2_long_press',event_types:['abc','button_2_long_press'],action:'double_press'},
      {event_type:'button_2_long_press',action:'double_press'}],
    ['event.doorbell','2026-11-01T00:00:00.125Z',{event_type:'bell_rang',event_types:['bell_rang','email']},{event_type:'bell_rang',event_types:['bell_rang']}],
  ];
  for (const [id,state,attributes,expected] of samples) {
    const local = sanitizeArchiveValue(id,state,attributes);
    assert.deepEqual(local,{state,attributes:expected});
    assert.deepEqual(sanitizeArchiveValue(id,local.state,local.attributes),local);
  }
  for (const value of ['https://host/secret','entry PIN 8432','6482','52.2315,6.2751','free text to avoid','MyPassword']) {
    assert.equal(sanitizeArchiveValue('select.washer',value,{options:[value]}).state,'unknown');
  }
});
test('archive Recorder jobs are constrained to a single requested entity and seven days', async () => {
  const make = (entityId, days) => '/history/period/' + encodeURIComponent(new Date(base).toISOString()) + '?filter_entity_id=' + entityId
    + '&end_time=' + encodeURIComponent(new Date(base + days * 86400000).toISOString()) + '&significant_changes_only=0';
  assert.equal(archiveHistoryRequest(make(id,7)),id);
  for (const path of [make(id,8),make(id,0),make(id + ',light.private',1),make(id,1) + '&x=y',make(id,1).replace('2026','%ZZ26')]) assert.equal(archiveHistoryRequest(path),null);
  const ha = { connected: true, archive: { ids:new Set([id]) }, request: async () => [[{...state(id,'on'), attributes:{secret:'token'}}]] };
  const c = new Connector({ homeAssistant: ha, log:()=>{} });
  const job = entity => ({id:crypto.randomUUID(),method:'GET',path:make(entity,1),expiresAt:Date.now()+20000});
  assert.equal((await c.execute(job('light.private'))).ok,false);
  const result = await c.execute(job(id));
  assert.equal(result.ok,true); assert.deepEqual(result.result[0][0].attributes,{});
});
test('pending deliveries survive a restart and clear only on the matching cloud acknowledgement', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'td-archive-'));
  const make = (connectorId, ack) => {
    const c = new Connector({ origin:'https://twin.test', dataDirectory:dir, homeAssistant:{snapshot:()=>({})},
      fetcher: async () => Response.json({ protocol:1,jobs:[],archiveAck:ack }), log:()=>{} });
    c.credentials = { token:'a'.repeat(64), connectorId }; return c;
  };
  try {
    const batch = { id:crypto.randomUUID(), startMs:1000, endMs:2000, entities:[] };
    const first = make('one',null);
    first.archiveQueue.push(batch); await first.persistArchive();
    const other = make('two',null); await other.restoreArchive(); assert.deepEqual(other.archiveQueue,[]);
    const retry = make('one','bad-ack'); await retry.restoreArchive(); await retry.exchange();
    assert.deepEqual(retry.archiveQueue,[batch]);
    const good = make('one',batch.id); await good.restoreArchive(); await good.exchange();
    assert.deepEqual(good.archiveQueue,[]);
    await retry.restoreArchive(); assert.deepEqual(retry.archiveQueue,[]);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
test('disconnect before the minute checkpoint persists short contact activations without claiming coverage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'td-interrupted-archive-'));
  let running, connector;
  try {
    const ha = new HomeAssistant({ token:'fixture' });
    ha.start = () => { ha.connected = true; ha.states = new Map(source); ha.configureArchive([id]); };
    ha.archiveCheckpoint = () => ha.archive.checkpoint(barrier(0),ha.states);
    let ready;
    const exchanged = new Promise(resolve => { ready = resolve; });
    connector = new Connector({ origin:'https://twin.test',dataDirectory:dir,homeAssistant:ha,log:()=>{},
      fetcher: async (_url,options) => {
        ready();
        return new Promise((_resolve,reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), {once:true}));
      } });
    connector.pair = async () => { connector.credentials = { connectorId:'paired-home',token:'a'.repeat(64) }; };
    running = connector.run(); await exchanged;
    ha.change(change('2026-11-01T00:00:07.000000Z','off','on'));
    ha.change(change('2026-11-01T00:00:08.500000Z','on','off'));
    ha.disconnect(); connector.stop(); await running;
    const resumed = new Connector({ origin:'https://twin.test',dataDirectory:dir,homeAssistant:{ snapshot:()=>({}) } });
    resumed.credentials = connector.credentials; await resumed.restoreArchive();
    assert.equal(resumed.archiveQueue.length,1);
    const batch = resumed.archiveQueue[0]; assert.equal(batch.observationsOnly,true);
    assert.deepEqual(batch.entities[0].events.map(e => [e.previous_state,e.state]),[['off','on'],['on','off']]);
    resumed.cloud = async (_path,body) => { assert.deepEqual(body.archive,batch); return {jobs:[],archiveAck:batch.id}; };
    await resumed.exchange(); assert.deepEqual(resumed.archiveQueue,[]);
  } finally { connector?.stop(); await running; await rm(dir,{recursive:true,force:true}); }
});
