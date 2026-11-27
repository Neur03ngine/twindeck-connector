import type { GraphEdge, GraphNode } from './contracts';
import type { GraphQueries } from './query';
import type { EntityState } from '../../app/devices/types';

const contactCategories = { door: 'DOOR_CONTACT', garage_door: 'DOOR_CONTACT', window: 'WINDOW_CONTACT', opening: 'OPENING_CONTACT' } as const;
export function contactCategory(state: EntityState) {
  const deviceClass = state.attributes?.device_class;
  return state.entity_id.startsWith('binary_sensor.') && typeof deviceClass === 'string' && Object.hasOwn(contactCategories, deviceClass)
    ? contactCategories[deviceClass as keyof typeof contactCategories] : null;
}
export function isContactCategory(value: unknown) {
  return value === 'DOOR_CONTACT' || value === 'WINDOW_CONTACT' || value === 'OPENING_CONTACT';
}
export const isDoorContact = (state: EntityState) => contactCategory(state) === 'DOOR_CONTACT';

/** Enumerate the complete authorized projection, without room-search/result limits. */
export function homeDoorContacts(graph: GraphQueries) {
  const incoming = new Map<string, GraphEdge[]>(), outgoing = new Map<string, GraphEdge[]>();
  for (const edge of graph.snapshot.edges) {
    incoming.set(edge.to, [...(incoming.get(edge.to) || []), edge]);
    outgoing.set(edge.from, [...(outgoing.get(edge.from) || []), edge]);
  }
  const parents = (node: GraphNode, kind: GraphEdge['kind'], parentKind: GraphNode['kind']) =>
    (incoming.get(node.id) || []).filter(edge => edge.kind === kind)
      .map(edge => graph.node(edge.from)).filter(parent => parent.kind === parentKind);
  const label = (node: GraphNode) => ({ name: String(node.attributes.longName || node.attributes.name || node.sourceId).slice(0, 160),
    ifcGuid: node.sourceId, modelId: node.modelId, sourceRevision: node.revision });
  const location = (entity: GraphNode, device: GraphNode, space: GraphNode, storey: GraphNode | null, building: GraphNode | null) => {
    const edge = (from: string, to: string, kind: GraphEdge['kind']) => (outgoing.get(from) || []).find(edge => edge.to === to && edge.kind === kind);
    const path = [building && storey ? edge(building.id, storey.id, 'HAS_STOREY') : null,
      storey ? edge(storey.id, space.id, 'HAS_SPACE') : null, edge(device.id, space.id, 'LOCATED_IN'), edge(device.id, entity.id, 'EXPOSES_ENTITY')]
      .filter((edge): edge is GraphEdge => !!edge).map(edge => ({ kind: edge.kind, evidence: edge.evidence }));
    return { room: label(space), storey: storey ? label(storey) : null, building: building ? label(building) : null, path };
  };
  type Location = ReturnType<typeof location>;
  return graph.snapshot.nodes.filter(node => node.kind === 'HAEntity' && node.attributes.category === 'DOOR_CONTACT')
    .map(entity => {
      const locations = parents(entity, 'EXPOSES_ENTITY', 'HADevice').flatMap(device =>
        (outgoing.get(device.id) || []).filter(edge => edge.kind === 'LOCATED_IN')
          .map(edge => graph.node(edge.to)).filter(space => space.kind === 'IfcSpace')
          .flatMap<Location>(space => {
            const storeys = parents(space, 'HAS_SPACE', 'IfcBuildingStorey');
            if (!storeys.length) return [location(entity, device, space, null, null)];
            return storeys.flatMap(storey => {
              const buildings = parents(storey, 'HAS_STOREY', 'IfcBuilding');
              return (buildings.length ? buildings : [null]).map(building => location(entity, device, space, storey, building));
            });
          }));
      return { entity, locations: [...new Map(locations.map(location => [JSON.stringify(location), location])).values()] };
    }).sort((a, b) => a.entity.sourceId.localeCompare(b.entity.sourceId));
}

/** A fresh batch supplies states; the graph supplies identities and confirmed locations. */
export function homeDoorStatus(graph: GraphQueries, states: EntityState[] | null, fetchedAt: string) {
  const contacts = homeDoorContacts(graph), indexed = new Set(contacts.map(contact => contact.entity.sourceId));
  // Never merge a newly discovered entity into graph evidence without indexing it first.
  const unindexed = new Set((states || []).filter(isDoorContact).filter(state => !indexed.has(state.entity_id)).map(state => state.entity_id));
  const byId = new Map<string, EntityState[]>();
  for (const state of states || []) byId.set(state.entity_id, [...(byId.get(state.entity_id) || []), state]);
  const readings = contacts.map(({ entity, locations }) => {
    const matches = byId.get(entity.sourceId) || [], raw = matches.length === 1 ? matches[0] : null;
    const valid = raw && isDoorContact(raw);
    const status: 'open' | 'closed' | 'unknown' = valid && raw.state === 'on' ? 'open' : valid && raw.state === 'off' ? 'closed' : 'unknown';
    return { entityId: entity.sourceId, name: String(entity.attributes.name || entity.sourceId).slice(0, 160), status,
      reason: status !== 'unknown' ? null : !states ? 'SOURCE_UNAVAILABLE' : !raw ? 'MISSING_OR_DUPLICATE_ENTITY'
        : !valid ? 'CONTACT_TYPE_CHANGED' : 'UNKNOWN_OR_UNAVAILABLE',
      lastChangedAt: raw && typeof raw.last_updated === 'string' && Number.isFinite(Date.parse(raw.last_updated)) ? raw.last_updated : null,
      locations: locations.slice(0, 4), omittedLocations: Math.max(0, locations.length - 4) };
  });
  const counts = { total: readings.length, open: 0, closed: 0, unknown: 0,
    unmapped: contacts.filter(contact => !contact.locations.length).length,
    withoutBuildingPath: contacts.filter(contact => !contact.locations.some(location => location.building)).length,
    unindexed: unindexed.size };
  for (const reading of readings) counts[reading.status]++;
  const priority = { open: 0, unknown: 1, closed: 2 };
  readings.sort((a, b) => priority[a.status] - priority[b.status]);
  const result = { scope: 'home', status: states ? 'CURRENT' : 'SOURCE_UNAVAILABLE', fetchedAt,
    snapshotAt: graph.snapshot.snapshotAt, counts, readings: readings.slice(0, 30), omittedReadings: Math.max(0, readings.length - 30),
    warnings: graph.snapshot.warnings,
    coverage: 'All indexed door and garage-door binary contacts in this home, including contacts without a room mapping. '
      + 'Locations follow confirmed HAS_STOREY / HAS_SPACE / LOCATED_IN / EXPOSES_ENTITY graph relationships; missing paths stay unknown. '
      + 'Counts cover every indexed contact even when reading details are omitted. Windows and generic opening contacts are not identified as doors. '
      + 'This does not cover doors without sensors. Report unknown readings, unindexed contacts (refresh the graph), missing mappings and omitted details. '
      + 'Never infer that all physical doors are closed. lastChangedAt is the HA update time, not the time of this check.' };
  while (JSON.stringify(result).length > 18000 && result.readings.length) {
    result.readings.pop(); result.omittedReadings++;
  }
  return result;
}
