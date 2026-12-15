import test from 'node:test';
import assert from 'node:assert/strict';
import { compileAutomation, validateAutomation, canonicalAutomation } from '../twindeck_connector/automations.mjs';

const home = '10000000-0000-4000-8000-000000000001', id = '20000000-0000-4000-8000-000000000001';
function schedule(heating = false) {
  const domain = heating ? 'climate' : 'light';
  return {
    name: 'Weekly', enabled: true, timezone: 'Europe/Amsterdam', version: 1, trigger: { type: 'weekly' },
    actions: [{ domain, selection: { mode: 'entities' }, entityIds: [domain + '.room', domain + '.hall'], operation: 'weekly' }],
    weekly: {
      group: heating ? 'heating' : 'lighting',
      ...(heating ? { temperatureUnit: '°C', presets: { away: 16, normal: 20, comfort: 22, night: 18 } } : {}),
      weeks: { [domain + '.room']: [
        [{ time: '21:00', value: heating ? 'night' : 'off' }, { time: '07:30', value: heating ? 'normal' : 50 }],
        [], [], [], [], [], [{ time: '23:59', value: heating ? 'comfort' : 'on' }],
      ] },
      vacation: { from: '2026-12-24', through: '2027-01-03' },
    },
  };
}
test('weekly schedules use local minutes and preserve on, off and dimming as distinct commands', () => {
  const config = compileAutomation(home, id, 1, schedule());
  const { for_each: devices, sequence } = config.actions[0].repeat;
  assert.deepEqual(devices, [
    { entity: 'light.hall', slots: [], levels: [] },
    { entity: 'light.room', slots: [450, 1260, 10079], levels: [50, 0, -1] },
  ]);
  assert.match(sequence[0].if[0].value_template, /is_state\(repeat.item.entity, 'on'\)/);
  const { choose, default: on } = sequence[0].then[1];
  assert.equal(choose[0].sequence[0].action, 'light.turn_off');
  assert.deepEqual(choose[1].sequence[0].data, { brightness_pct: '{{ level }}' });
  assert.equal(on[0].action, 'light.turn_on');
  assert.equal(on[0].data, undefined);
  assert.equal(canonicalAutomation(compileAutomation(home,id,1,JSON.parse(config.description).definition)), canonicalAutomation(config));
});
test('heating restores the previous weekly target after the inclusive end date and at startup', () => {
  const config = compileAutomation(home, id, 1, schedule(true));
  assert.match(config.variables.away, /'2026-12-24' <= now\(\).date\(\).isoformat\(\) <= '2027-01-03'/);
  assert.match(config.variables.resume, /homeassistant.*slot % 1440 == 0.*timedelta\(days=1\).*2027-01-03/);
  const { for_each: devices, sequence } = config.actions[0].repeat;
  assert.deepEqual(devices[1].levels, [20, 18, 22]);
  assert.match(sequence[0].if[0].value_template, /'temperature'\) != 16/);
  assert.match(sequence[0].then[0].variables.level, /length\) - 1.*16 if away else repeat.item.levels\[index\]/);
  assert.equal(sequence[0].then[1].action, 'climate.set_temperature');
});
test('vacation-only and weekly-only schedules compile without expanding destinations', () => {
  const d = schedule();
  d.weekly.weeks = {};
  assert.equal(compileAutomation(home,id,1,d).actions[0].repeat.for_each.length, 2);
  const normal = schedule();
  normal.weekly.vacation = null;
  normal.actions[0].entityIds.pop();
  assert.equal(compileAutomation(home,id,1,normal).variables.away, false);
});
test('invalid targets, arbitrary templates, ambiguous times, dates and brightness fail closed', () => {
  for (const change of [
    d => d.weekly.vacation = null,
    d => d.weekly.vacation.through = '2027-02-29',
    d => d.weekly.vacation.from = '2027-01-04',
    d => d.actions[0].entityIds.push('switch.hall'),
    d => d.actions[0].selection.mode = 'home',
    d => d.actions[0].operation = 'turn_on',
    d => d.weekly.weeks['light.extra'] = d.weekly.weeks['light.room'],
    d => d.weekly.weeks['light.room'].pop(),
    d => d.weekly.weeks['light.room'][0][0].time = '07:30',
    d => d.weekly.weeks['light.room'][0][0].time = '24:00',
    d => d.weekly.weeks['light.room'][0][0].data = {},
    ...[0, 101, 2.5, '50', '{{ states }}'].map(value => d => d.weekly.weeks['light.room'][0][0].value = value),
  ]) {
    const d = schedule();
    change(d);
    assert.throws(() => validateAutomation(d));
  }
  const heat = schedule(true);
  heat.weekly.presets.away = '{{ states }}';
  assert.throws(() => validateAutomation(heat));
});
