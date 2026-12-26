import type { DeviceSettings, Discovery, EntityState, ModelReference } from '../../app/devices/types';
import { additionalIfcElementKinds, GraphError, identity, ifcKinds, isBuildingObject, edgeKinds, limits, sha256 } from './contracts';
import { contactCategory } from './homeDoors';
import { normalizeDocumentType } from '../contracts/documentTypes';
import { isDrawingType } from '../contracts/documentMetadata';
import { isSecurityEntity } from '../contracts/deviceCategories';
import { compatibleIfcDeviceClass, resolveIfcDeviceReference, type ModelVersionFamilies } from '../contracts/ifcDeviceReference';
import type { Association, DocumentRecord, EdgeKind, Evidence, GraphEdge, GraphNode, GraphTask, IfcModel, LinkedElement, Snapshot } from './contracts';

export type ProjectionSources = { homeId: string; models: IfcModel[]; instanceId: string;
  modelVersionFamilies?: ModelVersionFamilies;
  discovery: Discovery; states: EntityState[]; settings: DeviceSettings; settingsRevision: number;
  documents: DocumentRecord[]; associations: Association[]; tasks?: GraphTask[]; linkedElements?: LinkedElement[]; warnings?: string[] };
const text = (value: unknown) => typeof value === 'string' ? value.slice(0, 300) : null;
const fields: Record<string, string[]> = {
  IfcWall: ['height', 'length', 'width', 'grossFootprintArea', 'grossVolume', 'grossSideArea', 'netSideArea', 'netVolume'],
  IfcSpace: ['height', 'grossPerimeter', 'grossFloorArea', 'netFloorArea', 'grossCeilingArea', 'grossVolume', 'netVolume'],
};
const unitFor = (key: string) => /Volume$/.test(key) ? 'm³' : /Area$/.test(key) ? 'm²' : 'm';
const expandedIfcKinds = new Set<string>(additionalIfcElementKinds);

function documentEdge(kind: Association['targetKind'], target: GraphNode | undefined): EdgeKind | undefined {
  if (!target) return;
  switch (kind) {
    case 'IFC_SPACE': return target.kind === 'IfcSpace' ? 'DOCUMENT_REFERENCES_SPACE' : undefined;
    case 'DEVICE_GROUP': return target.kind === 'DeviceGroup' ? 'DOCUMENT_REFERENCES_GROUP' : undefined;
    case 'IFC_OBJECT': return isBuildingObject(target.kind) ? 'DOCUMENT_REFERENCES_OBJECT' : undefined;
    case 'HA_DEVICE': return target.kind === 'HADevice' && target.attributes.virtual === false ? 'DOCUMENT_REFERENCES_OBJECT' : undefined;
  }
}

/** Full replacement from a complete source read: no append-only ghosts or unconfirmed edges. */
export async function projectGraph(source: ProjectionSources, now = new Date().toISOString()): Promise<Snapshot> {
  const { homeId } = source, nodes = new Map<string, GraphNode>(), edges = new Map<string, GraphEdge>();
  const warnings = [...(source.warnings || [])];
  if (!homeId || source.models.length > 20 || source.documents.length > 1000 || source.states.length > 5000) throw new GraphError('INVALID_ARGUMENT');
  const ref = (...parts: string[]) => identity(homeId, ...parts);
  function addNode(node: GraphNode) {
    const old = nodes.get(node.id);
    if (old && JSON.stringify(old) !== JSON.stringify(node)) throw new GraphError('INVALID_ARGUMENT');
    nodes.set(node.id, node);
    if (nodes.size > limits.nodes) throw new GraphError('INVALID_ARGUMENT');
    return node.id;
  }
  function addEdge(kind: EdgeKind, from: string, to: string, evidence: Evidence, attributes: Record<string, unknown> = {}) {
    if (!nodes.has(from) || !nodes.has(to)) { warnings.push('UNRESOLVED_RELATIONSHIP'); return; }
    // A source relation can have many endpoints; do not collapse distinct IFC assertions.
    const id = ref('edge', kind, evidence.sourceSystem, evidence.sourceRecordId, from, to);
    const edge = { id, homeId, from, to, kind, evidence, attributes };
    if (edges.has(id) && JSON.stringify(edges.get(id)) !== JSON.stringify(edge)) throw new GraphError('INVALID_ARGUMENT');
    edges.set(id, edge);
    if (edges.size > limits.edges) throw new GraphError('INVALID_ARGUMENT');
  }
  const modelIds = new Set<string>();
  for (const model of source.models) {
    if (modelIds.has(model.modelId) || !/^[a-f0-9]{64}$/.test(model.revision)) throw new GraphError('INVALID_ARGUMENT');
    modelIds.add(model.modelId);
    const modelRef = ref('model', model.modelId, 'revision', model.revision);
    const evidence = (id: string, sourcePath?: string): Evidence => ({ sourceSystem: 'IFC', sourceRecordId: id,
      sourceRevision: model.revision, evidenceType: 'DIRECT', ...(sourcePath ? { sourcePath } : {}) });
    // Both trusted extractor generations enumerated every IfcWindow subtype,
    // including windows without room boundaries. Require their capability signature.
    const capabilities = model.capabilities;
    const legacyWindowInventory = capabilities?.windowSpaceBoundaries === true
      && (capabilities.expandedElementInventory === true
        || capabilities.doorSpaceBoundaries === true && capabilities.doorInventory === true);
    const windowInventory = capabilities?.windowInventory === true
      || (capabilities?.windowInventory === undefined && legacyWindowInventory);
    addNode({ id: modelRef, homeId, kind: 'IfcSourceModel', sourceId: model.modelId, modelId: model.modelId,
      revision: model.revision, attributes: { doorSpaceBoundaries: model.capabilities?.doorSpaceBoundaries === true,
        doorInventory: model.capabilities?.doorInventory === true,
        windowSpaceBoundaries: model.capabilities?.windowSpaceBoundaries === true, windowInventory }, evidence: evidence(model.modelId) });
    const guids = new Set<string>();
    for (const entity of model.entities) {
      if (!ifcKinds.includes(entity.ifcClass) || guids.has(entity.guid)) throw new GraphError('INVALID_ARGUMENT');
      guids.add(entity.guid);
      const quantities: Record<string, unknown> = {};
      for (const key of fields[entity.ifcClass] || []) {
        const q = entity.quantities?.[key];
        if (!q) { quantities[key] = null; continue; }
        // Keep unconvertible source values, but never publish an invented normalized value.
        const valid = typeof q.value === 'number' && Number.isFinite(q.value) && q.value >= 0
          && typeof q.sourceValue === 'number' && Number.isFinite(q.sourceValue) && q.sourceValue >= 0
          && typeof q.factor === 'number' && Number.isFinite(q.factor) && q.factor > 0 && q.unit === unitFor(key)
          && !!text(q.sourceUnit) && !!text(q.sourcePath)
          && Math.abs(q.value - q.sourceValue * q.factor) <= 1e-8 * Math.max(1, Math.abs(q.value));
        quantities[key] = { value: valid ? q.value : null, unit: valid ? q.unit : null,
          sourceValue: typeof q.sourceValue === 'number' && Number.isFinite(q.sourceValue) ? q.sourceValue : null,
          sourceUnit: text(q.sourceUnit), sourcePath: text(q.sourcePath), factor: valid ? q.factor : null };
      }
      const props = entity.properties || {};
      const attributes = { name: text(entity.name), longName: text(entity.longName), number: null,
        rendered: entity.rendered === true, quantities,
        ...(entity.ifcClass === 'IfcSpace' && typeof entity.geometryFloorAreaM2 === 'number'
          && Number.isFinite(entity.geometryFloorAreaM2) && entity.geometryFloorAreaM2 > 0
          ? { geometryFloorAreaM2: entity.geometryFloorAreaM2 } : {}),
        ...(entity.ifcClass === 'IfcWall' ? {
          isExternal: typeof props.isExternal === 'boolean' ? props.isExternal : null,
          loadBearing: typeof props.loadBearing === 'boolean' ? props.loadBearing : null, fireRating: text(props.fireRating),
          propertyPaths: { isExternal: 'Pset_WallCommon.IsExternal', loadBearing: 'Pset_WallCommon.LoadBearing', fireRating: 'Pset_WallCommon.FireRating' },
        } : {}),
        materials: (entity.materials || []).map(material => ({ name: text(material.name), sourceRecordId: text(material.sourceRecordId) })),
      };
      // IFC nodes remain version-specific. Device links resolve against the active model below.
      const nodeId = ref('model', model.modelId, 'revision', model.revision, 'ifc', entity.guid);
      addNode({ id: nodeId, homeId, kind: entity.ifcClass, sourceId: entity.guid, modelId: model.modelId,
        revision: model.revision, attributes, evidence: evidence(entity.guid) });
      addEdge('FROM_MODEL', nodeId, modelRef, evidence(entity.guid, 'sourceSha256'));
      for (const classification of entity.classifications || []) {
        const id = ref('model', model.modelId, 'revision', model.revision, 'classification',
          classification.sourceRecordId, entity.guid);
        addNode({ id, homeId, kind: 'ClassificationRef', sourceId: classification.sourceRecordId, modelId: model.modelId,
          revision: model.revision, attributes: { system: text(classification.system), edition: text(classification.edition),
            code: text(classification.code), name: text(classification.name) }, evidence: evidence(classification.sourceRecordId) });
        addEdge('HAS_CLASSIFICATION', nodeId, id, evidence(classification.sourceRecordId, 'IfcRelAssociatesClassification'));
      }
    }
    for (const relation of model.relations) {
      const from = ref('model', model.modelId, 'revision', model.revision, 'ifc', relation.from);
      const to = ref('model', model.modelId, 'revision', model.revision, 'ifc', relation.to);
      const a = nodes.get(from), b = nodes.get(to);
      if (!a || !b) { warnings.push('UNRESOLVED_IFC_ENDPOINT'); continue; }
      let kind: EdgeKind;
      if (relation.type === 'IfcRelSpaceBoundary') {
        if (b.kind !== 'IfcSpace') throw new GraphError('INVALID_ARGUMENT');
        if (a.kind === 'IfcWall') kind = 'BOUNDS_SPACE';
        else if (a.kind === 'IfcDoor') kind = 'DOOR_IN_SPACE';
        else if (a.kind === 'IfcWindow') kind = 'WINDOW_IN_SPACE';
        else if (expandedIfcKinds.has(a.kind)) kind = 'IFC_BOUNDS_SPACE';
        else throw new GraphError('INVALID_ARGUMENT');
      } else if (relation.type === 'IfcRelVoidsElement' || relation.type === 'IfcRelFillsElement') {
        if (!isBuildingObject(a.kind) || a.kind === 'IfcOpeningElement' || b.kind !== 'IfcOpeningElement') throw new GraphError('INVALID_ARGUMENT');
        kind = relation.type === 'IfcRelVoidsElement' ? 'IFC_HAS_OPENING' : 'IFC_FILLS_OPENING';
      } else if (relation.type === 'IfcRelAggregates') {
        const hierarchy: Record<string, EdgeKind> = { 'IfcProject:IfcSite': 'HAS_SITE', 'IfcSite:IfcBuilding': 'HAS_BUILDING',
          'IfcBuilding:IfcBuildingStorey': 'HAS_STOREY', 'IfcBuildingStorey:IfcSpace': 'HAS_SPACE' };
        kind = hierarchy[`${a.kind}:${b.kind}`] || 'IFC_AGGREGATES';
      } else if (relation.type === 'IfcRelContainedInSpatialStructure') {
        kind = a.kind === 'IfcBuildingStorey' && b.kind === 'IfcWall' ? 'CONTAINS_WALL'
          : a.kind === 'IfcBuildingStorey' && b.kind === 'IfcSpace' ? 'HAS_SPACE' : 'IFC_CONTAINED_IN';
      } else throw new GraphError('INVALID_ARGUMENT');
      addEdge(kind, kind === 'IFC_CONTAINED_IN' ? to : from, kind === 'IFC_CONTAINED_IN' ? from : to, evidence(relation.id, relation.type), { sourceIfcClass: relation.type,
        physicalOrVirtualBoundary: text(relation.physicalOrVirtualBoundary), internalOrExternalBoundary: text(relation.internalOrExternalBoundary) });
    }
  }
  const modelRevisions = new Map(source.models.map(model => [model.modelId, model.revision]));
  const extractedKinds = new Set(ifcKinds.filter(kind => !expandedIfcKinds.has(kind)).map(kind => kind.toUpperCase()));
  for (const element of source.linkedElements || []) {
    const revision = modelRevisions.get(element.modelId);
    if (!revision || !/^Ifc[A-Za-z0-9]+$/i.test(element.ifcClass) || (extractedKinds.has(element.ifcClass.toUpperCase()) && element.ifcClass.toUpperCase() !== 'IFCWINDOW')) continue;
    const id = ref('model', element.modelId, 'revision', revision, 'ifc', element.ifcGuid);
    if (nodes.has(id)) continue;
    const evidence: Evidence = { sourceSystem: 'TWINDECK_SUPABASE', sourceRecordId: element.ifcGuid,
      sourceRevision: revision, sourcePath: 'home_nodes', evidenceType: 'DIRECT' };
    addNode({ id, homeId, kind: /^IfcWindow(?:StandardCase)?$/i.test(element.ifcClass) ? 'IfcWindow' : 'IfcElement', modelId: element.modelId, sourceId: element.ifcGuid, revision,
      attributes: { name: text(element.name), ifcClass: text(element.ifcClass) }, evidence });
    addEdge('FROM_MODEL', id, ref('model', element.modelId, 'revision', revision), evidence);
  }
  const spaces = [...nodes.values()].filter(node => node.kind === 'IfcSpace');
  const deviceTargets = new Map<string, { guid: string; sourceModelId: string; node: GraphNode }[]>();
  for (const node of nodes.values()) {
    if (!node.modelId || node.kind === 'IfcSourceModel' || node.kind === 'ClassificationRef') continue;
    const targets = deviceTargets.get(node.sourceId) ?? [];
    targets.push({ guid: node.sourceId, sourceModelId: node.modelId, node });
    deviceTargets.set(node.sourceId, targets);
  }
  function deviceTarget(reference: ModelReference, compatible: (node: GraphNode) => boolean) {
    return resolveIfcDeviceReference(reference, deviceTargets.get(reference.guid) ?? [], '', source.modelVersionFamilies,
      target => compatible(target.node))?.node;
  }
  // Device groups retain their existing exact model binding.
  function spaceFor(guid: string, modelId?: string) {
    const matches = spaces.filter(node => node.sourceId === guid && (!modelId || node.modelId === modelId || `cloud-${node.modelId}` === modelId));
    if (matches.length !== 1) { warnings.push('UNRESOLVED_SPACE_MAPPING'); return null; }
    return matches[0];
  }
  function mappedSpace(guid: string, modelId: string) {
    if (!modelId) return spaceFor(guid);
    const space = deviceTarget({ guid, modelId, sourceModelId: modelId }, node => node.kind === 'IfcSpace');
    if (!space) warnings.push('UNRESOLVED_SPACE_MAPPING');
    return space;
  }
  const settingsEvidence = (record: string, derived = false): Evidence => ({ sourceSystem: 'TWINDECK_DEVICES', sourceRecordId: record,
    sourceRevision: String(source.settingsRevision), evidenceType: derived ? 'CONFIRMED_DERIVED' : 'CONFIRMED_MANUAL' });
  const registry = new Map(source.discovery.registryEntities.map(entity => [entity.entity_id, entity]));
  const disabledEntities = new Set(source.discovery.registryEntities.filter(entity => entity.disabled_by).map(entity => entity.entity_id));
  // Object links are saved per physical device. A device exposing two contacts
  // cannot identify which one monitors the selected door or window.
  const contactCounts = new Map<string, number>();
  for (const state of source.states) {
    if (disabledEntities.has(state.entity_id) || !contactCategory(state)) continue;
    const key = registry.get(state.entity_id)?.device_id || `home_assistant:${state.entity_id}`;
    contactCounts.set(key, (contactCounts.get(key) || 0) + 1);
  }
  function addMonitor(entityRef: string, reference: ModelReference, ifcClass: string, recordId: string) {
    const target = deviceTarget(reference, node => (node.kind === 'IfcDoor' || node.kind === 'IfcWindow')
      && !!ifcClass && compatibleIfcDeviceClass(ifcClass, node.kind));
    if (target) {
      addEdge('MONITORS', entityRef, target.id, settingsEvidence(recordId, true));
    }
  }
  const deviceIds = new Map<string, string>();
  const availableDevices = new Set<string>(), securityDevices = new Set<string>();
  const hardware = new Map(source.discovery.registryDevices.map(device => [device.id, device]));
  for (const state of source.states) {
    if (!/^[a-z_]+\.[a-z0-9_]+$/.test(state.entity_id)) throw new GraphError('INVALID_ARGUMENT');
    const registered = registry.get(state.entity_id);
    if (disabledEntities.has(state.entity_id)) continue;
    const domain = state.entity_id.split('.')[0];
    const physicalId = registered?.device_id || `virtual-entity:${state.entity_id}`;
    const configurationKey = registered?.device_id || `home_assistant:${state.entity_id}`;
    const configuration = source.settings.deviceConfigurations?.[configurationKey];
    if (registered?.device_id) {
      availableDevices.add(physicalId);
      if (configuration?.category === 'security' || isSecurityEntity(domain, state.attributes.device_class)) securityDevices.add(physicalId);
    }
    const hardwareName = hardware.get(physicalId)?.name || '';
    const appliance = configuration?.category === 'appliance' || /washer|washing.machine|wasmachine|laundry|dryer|droger/i.test(`${state.entity_id} ${state.attributes.friendly_name || ''} ${hardwareName}`);
    const contact = contactCategory(state);
    const category = contact ?? (configuration?.category === 'energy' ? 'ENERGY' : domain === 'light' ? 'LIGHT'
      : domain === 'climate' && configuration?.category === 'heating' ? 'HEATING' : appliance ? 'APPLIANCE' : null);
    if (!category) continue;
    const deviceRef = ref('ha', source.instanceId, 'device', physicalId);
    const entityRef = ref('ha', source.instanceId, 'entity', state.entity_id);
    const haEvidence: Evidence = { sourceSystem: 'HOME_ASSISTANT', sourceRecordId: state.entity_id,
      sourceRevision: source.instanceId, evidenceType: 'DIRECT' };
    if (!nodes.has(deviceRef)) {
      const device = hardware.get(physicalId);
      addNode({ id: deviceRef, homeId, kind: 'HADevice', sourceId: physicalId, modelId: null, revision: source.instanceId,
        attributes: { name: text(device?.name_by_user || device?.name), virtual: !registered?.device_id },
        evidence: { ...haEvidence, sourceRecordId: physicalId, sourcePath: registered?.device_id ? 'device_registry' : 'virtual-entity' } });
    }
    addNode({ id: entityRef, homeId, kind: 'HAEntity', sourceId: state.entity_id, modelId: null, revision: source.instanceId,
      attributes: { name: text(state.attributes.friendly_name), category }, evidence: haEvidence });
    addEdge('EXPOSES_ENTITY', deviceRef, entityRef, haEvidence);
    deviceIds.set(physicalId, deviceRef); deviceIds.set(`home_assistant:${state.entity_id}`, deviceRef);
    if (configuration) {
      const room = configuration.room;
      const space = room && (room.sourceModelId || room.sourceModelFamilyId)
        ? deviceTarget(room, node => node.kind === 'IfcSpace') : undefined;
      if (room && !space) warnings.push('UNRESOLVED_SPACE_MAPPING');
      if (space) addEdge('LOCATED_IN', deviceRef, space.id, settingsEvidence(`deviceConfigurations.${configurationKey}.room`));
      if (contact && contactCounts.get(configurationKey) === 1 && configuration.object) {
        const object = configuration.object;
        addMonitor(entityRef, { ...object, sourceModelId: object.sourceModelId ?? object.modelId },
          object.ifcClass, `deviceConfigurations.${configurationKey}.object`);
      }
    } else {
      const mapping = source.settings.deviceIfcMappings?.[configurationKey];
      if (contact && contactCounts.get(configurationKey) === 1 && mapping?.status === 'CONFIRMED'
        && mapping.haDeviceId === configurationKey && mapping.entityIds?.includes(state.entity_id) && mapping.ifcGuid && mapping.ifcClass) {
        addMonitor(entityRef, { guid: mapping.ifcGuid, modelId: mapping.modelId, sourceModelId: mapping.modelId },
          mapping.ifcClass, `deviceIfcMappings.${configurationKey}`);
      }
      if (mapping?.status === 'CONFIRMED' && mapping.ifcClass === 'IfcSpace' && mapping.ifcGuid) {
        const space = mappedSpace(mapping.ifcGuid, mapping.modelId);
        if (space) addEdge('LOCATED_IN', deviceRef, space.id, settingsEvidence(`deviceIfcMappings.${configurationKey}`));
      } else if (!mapping || mapping.status === 'UNMAPPED') {
        const areaId = registered?.area_id || source.discovery.registryDevices.find(device => device.id === physicalId)?.area_id;
        const area = areaId ? source.settings.areaIfcMappings?.[areaId] : null;
        if (area?.status === 'CONFIRMED' && area.ifcGuid) {
          const space = mappedSpace(area.ifcGuid, area.modelId);
          if (space) addEdge('LOCATED_IN', deviceRef, space.id, settingsEvidence(`areaIfcMappings.${areaId}`, true), { viaArea: areaId });
        }
      }
    }
  }
  // An appliance can have a registered identity even when none of its entity
  // types provide readings supported by the assistant.
  for (const physicalId of availableDevices) {
    const device = hardware.get(physicalId);
    if (!device || deviceIds.has(physicalId)) continue;
    const id = ref('ha', source.instanceId, 'device', physicalId);
    addNode({ id, homeId, kind: 'HADevice', sourceId: physicalId, modelId: null, revision: source.instanceId,
      attributes: { name: text(device.name_by_user || device.name), virtual: false, sensitive: securityDevices.has(physicalId) },
      evidence: { sourceSystem: 'HOME_ASSISTANT', sourceRecordId: physicalId, sourceRevision: source.instanceId,
        sourcePath: 'device_registry', evidenceType: 'DIRECT' } });
  }
  for (const group of source.settings.groups) {
    if (group.type !== 'light') { warnings.push('UNSUPPORTED_GROUP_TYPE'); continue; }
    const id = ref('group', group.id);
    addNode({ id, homeId, kind: 'DeviceGroup', sourceId: group.id, modelId: null, revision: String(source.settingsRevision),
      attributes: { name: text(group.name), type: 'light' }, evidence: settingsEvidence(`groups.${group.id}`) });
    const space = group.sourceModelId ? spaceFor(group.space_guid, group.sourceModelId) : null;
    if (space) addEdge('GROUP_IN_SPACE', id, space.id, settingsEvidence(`groups.${group.id}.space_guid`));
    else warnings.push('GROUP_LOCATION_REQUIRES_MODEL_CONFIRMATION');
    for (const member of group.device_ids) {
      const device = deviceIds.get(member);
      if (device) addEdge('GROUP_HAS_DEVICE', id, device, settingsEvidence(`groups.${group.id}.device_ids`));
      else warnings.push('UNRESOLVED_GROUP_MEMBER');
    }
  }
  for (const document of source.documents) {
    if (document.homeId !== homeId) throw new GraphError('FORBIDDEN');
    if (document.lifecycleStatus !== 'ready') continue;
    const id = ref('document', document.id);
    const evidence: Evidence = { sourceSystem: 'TWINDECK_DOCUMENTS', sourceRecordId: document.id,
      sourceRevision: String(document.versionNumber), evidenceType: 'DIRECT' };
    // Project the fixed drawing classification. Read filenames and other metadata from the authorized source.
    const attributes = normalizeDocumentType(document.documentType) === 'Tekening' && isDrawingType(document.drawingType)
      ? { documentType: 'Tekening', drawingType: document.drawingType } : {};
    addNode({ id, homeId, kind: 'Document', sourceId: document.id, modelId: null, revision: String(document.versionNumber), attributes, evidence });
    for (const association of source.associations.filter(link => link.documentId === document.id)) {
      if (association.homeId !== homeId) throw new GraphError('FORBIDDEN');
      if (!association.confirmedBy || !Number.isFinite(Date.parse(association.confirmedAt))
        || document.graphReviewPending || association.documentVersion !== document.versionNumber) { warnings.push('DOCUMENT_LINK_REQUIRES_REVIEW'); continue; }
      const kind = documentEdge(association.targetKind, nodes.get(association.targetRef));
      if (!kind) { warnings.push('UNRESOLVED_DOCUMENT_TARGET'); continue; }
      addEdge(kind, id, association.targetRef,
        { ...evidence, sourceSystem: association.sourceSystem || evidence.sourceSystem, sourceRecordId: association.id, evidenceType: 'CONFIRMED_MANUAL' });
    }
    // Legacy GUID-only links have no model/version provenance. Keep unresolved until explicitly confirmed.
    if (document.ifcGuid) warnings.push('LEGACY_DOCUMENT_GUID_REQUIRES_MODEL_CONFIRMATION');
  }
  for (const task of source.tasks || []) {
    if (task.homeId !== homeId) throw new GraphError('FORBIDDEN');
    const id = ref('task', task.id), revision = String(task.revision);
    const evidence: Evidence = { sourceSystem: 'TWINDECK_WORK', sourceRecordId: task.id, sourceRevision: revision, evidenceType: 'DIRECT' };
    addNode({ id, homeId, kind: 'MaintenanceTask', modelId: null, sourceId: task.id, revision, evidence,
      attributes: { name: text(task.title), status: task.status, dueDate: task.dueDate, dueTime: task.dueTime, timezone: task.timezone } });
    for (const element of task.elements) {
      const modelRevision = modelRevisions.get(element.modelId);
      const target = modelRevision && nodes.get(ref('model', element.modelId, 'revision', modelRevision, 'ifc', element.ifcGuid));
      if (target && (target.kind === 'IfcSpace' || isBuildingObject(target.kind))) {
        addEdge('TASK_APPLIES_TO', id, target.id, { ...evidence, sourcePath: 'home_tasks.elements' });
      } else warnings.push('UNRESOLVED_TASK_TARGET');
    }
    for (const link of task.deviceLinks || []) {
      const target = nodes.get(link.targetRef);
      if (target?.kind === 'HADevice' && target.attributes.virtual === false) {
        addEdge('TASK_APPLIES_TO', id, target.id, { sourceSystem: 'TWINDECK_WORK', sourceRecordId: link.sourceTaskId,
          sourceRevision: link.confirmedAt, sourcePath: 'kg_task_devices',
          evidenceType: link.sourceTaskId === task.id ? 'CONFIRMED_MANUAL' : 'CONFIRMED_DERIVED' });
      } else warnings.push('UNRESOLVED_TASK_TARGET');
    }
    if (task.documentId && nodes.has(ref('document', task.documentId))) {
      addEdge('TASK_REFERENCES_DOCUMENT', id, ref('document', task.documentId), { ...evidence, sourcePath: 'home_tasks.document_id' });
    }
  }
  const hashedEdges = await Promise.all([...edges.values()].map(async edge => ({ ...edge, id: ref('edge', await sha256(edge.id)) })));
  const snapshot: Snapshot = { schemaVersion: 1, homeId, snapshotAt: now, fingerprint: '',
    nodes: [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id)), edges: hashedEdges.sort((a, b) => a.id.localeCompare(b.id)),
    warnings: [...new Set(warnings)] };
  snapshot.fingerprint = await snapshotFingerprint(snapshot);
  validateSnapshot(snapshot, homeId);
  return snapshot;
}

export function snapshotFingerprint(snapshot: Snapshot) {
  return sha256(JSON.stringify({ ...snapshot, snapshotAt: '', fingerprint: '', sourceStamp: undefined }));
}

export function validateSnapshot(snapshot: Snapshot, homeId: string) {
  if (!snapshot || snapshot.schemaVersion !== 1 || snapshot.homeId !== homeId || !Number.isFinite(Date.parse(snapshot.snapshotAt))
    || !Array.isArray(snapshot.nodes) || !Array.isArray(snapshot.edges)
    || snapshot.nodes.length > limits.nodes || snapshot.edges.length > limits.edges
    || new TextEncoder().encode(JSON.stringify(snapshot)).byteLength > limits.snapshotBytes) throw new GraphError('SOURCE_UNAVAILABLE');
  const nodes = new Map(snapshot.nodes.map(node => [node.id, node]));
  if (nodes.size !== snapshot.nodes.length || snapshot.nodes.some(node => node.homeId !== homeId)
    || new Set(snapshot.edges.map(edge => edge.id)).size !== snapshot.edges.length
    || snapshot.edges.some(edge => edge.homeId !== homeId || !nodes.has(edge.from) || !nodes.has(edge.to)
      || !edgeKinds.includes(edge.kind) || !edge.evidence.sourceRecordId
      || !['DIRECT', 'CONFIRMED_MANUAL', 'CONFIRMED_DERIVED', 'GEOMETRY_DERIVED'].includes(edge.evidence.evidenceType))) throw new GraphError('SOURCE_UNAVAILABLE');
  const parents = new Map<string, Set<string>>();
  const hierarchy = snapshot.edges.filter(edge => ['HAS_SITE', 'HAS_BUILDING', 'HAS_STOREY', 'HAS_SPACE', 'CONTAINS_WALL', 'IFC_AGGREGATES', 'IFC_CONTAINED_IN'].includes(edge.kind))
    .map(edge => edge.kind === 'IFC_CONTAINED_IN' ? { ...edge, from: edge.to, to: edge.from } : edge);
  for (const edge of hierarchy) {
    const list = parents.get(edge.to) || new Set<string>(); list.add(edge.from); parents.set(edge.to, list);
    if (list.size > 1) throw new GraphError('SOURCE_UNAVAILABLE');
  }
  for (const start of parents.keys()) {
    const seen = new Set<string>(); let next: string | undefined = start;
    while (next) {
      if (seen.has(next)) throw new GraphError('SOURCE_UNAVAILABLE');
      seen.add(next); next = parents.get(next)?.values().next().value;
    }
  }
}
