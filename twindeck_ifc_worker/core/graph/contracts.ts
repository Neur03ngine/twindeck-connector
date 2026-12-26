/** Portable ontology. Source systems, rather than this rebuildable projection, own facts. */
export const additionalIfcElementKinds = [
  'IfcSlab', 'IfcCovering', 'IfcOpeningElement', 'IfcRoof', 'IfcStair', 'IfcStairFlight',
  'IfcRailing', 'IfcPlate', 'IfcFurniture', 'IfcSanitaryTerminal', 'IfcBuildingElementProxy',
  'IfcElectricAppliance', 'IfcBoiler', 'IfcElectricDistributionBoard', 'IfcSpaceHeater',
] as const;
export const ifcKinds = ['IfcProject', 'IfcSite', 'IfcBuilding', 'IfcBuildingStorey', 'IfcWall', 'IfcSpace', 'IfcDoor', 'IfcWindow',
  ...additionalIfcElementKinds] as const;
const buildingObjectKinds = new Set<string>(['IfcWall', 'IfcDoor', 'IfcWindow', 'IfcElement', ...additionalIfcElementKinds]);
export type IfcKind = typeof ifcKinds[number];
export type NodeKind = IfcKind | 'IfcSourceModel' | 'ClassificationRef' | 'HADevice' | 'HAEntity' | 'DeviceGroup' | 'Document' | 'MaintenanceTask' | 'IfcElement';
export function isBuildingObject(kind: NodeKind) {
  return buildingObjectKinds.has(kind);
}
export const edgeKinds = ['HAS_SITE', 'HAS_BUILDING', 'HAS_STOREY', 'HAS_SPACE', 'CONTAINS_WALL', 'BOUNDS_SPACE', 'DOOR_IN_SPACE', 'WINDOW_IN_SPACE', 'MONITORS',
  'HAS_CLASSIFICATION', 'FROM_MODEL', 'EXPOSES_ENTITY', 'LOCATED_IN', 'GROUP_HAS_DEVICE', 'GROUP_IN_SPACE',
  'DOCUMENT_REFERENCES_SPACE', 'DOCUMENT_REFERENCES_GROUP', 'DOCUMENT_REFERENCES_OBJECT', 'TASK_APPLIES_TO', 'TASK_REFERENCES_DOCUMENT',
  'IFC_AGGREGATES', 'IFC_CONTAINED_IN', 'IFC_BOUNDS_SPACE', 'IFC_HAS_OPENING', 'IFC_FILLS_OPENING',
  'CONNECTS_SPACE', 'FINISHES_SPACE', 'INTERSECTS_SPACE', 'ADJACENT_TO', 'CONNECTED_TO'] as const;
export type EdgeKind = typeof edgeKinds[number];
export type Evidence = { sourceSystem: string; sourceRecordId: string; sourceRevision: string;
  evidenceType: 'DIRECT' | 'CONFIRMED_MANUAL' | 'CONFIRMED_DERIVED' | 'GEOMETRY_DERIVED'; sourcePath?: string };
export type Quantity = { value: number | null; unit: string | null; sourceValue: number | null;
  sourceUnit: string | null; sourcePath: string; factor: number | null };
export type GraphNode = { id: string; homeId: string; kind: NodeKind; sourceId: string; modelId: string | null;
  revision: string; attributes: Record<string, unknown>; evidence: Evidence };
export type GraphEdge = { id: string; homeId: string; from: string; to: string; kind: EdgeKind;
  evidence: Evidence; attributes: Record<string, unknown> };
export type Snapshot = { schemaVersion: 1; homeId: string; snapshotAt: string; fingerprint: string; sourceStamp?: string;
  nodes: GraphNode[]; edges: GraphEdge[]; warnings: string[] };
export type IfcEntity = { guid: string; ifcClass: IfcKind; name?: string | null; longName?: string | null;
  geometryFloorAreaM2?: number;
  rendered?: boolean; quantities?: Record<string, Quantity>; properties?: Record<string, unknown>;
  materials?: { name: string; sourceRecordId: string }[];
  classifications?: { system: string | null; edition: string | null; code: string | null; name: string | null; sourceRecordId: string }[] };
export type IfcModel = { modelId: string; revision: string; capabilities?: { doorSpaceBoundaries?: boolean; doorInventory?: boolean;
  windowSpaceBoundaries?: boolean; windowInventory?: boolean; expandedElementInventory?: boolean }; entities: IfcEntity[];
  relations: { id: string; type: 'IfcRelAggregates' | 'IfcRelContainedInSpatialStructure' | 'IfcRelSpaceBoundary'
    | 'IfcRelVoidsElement' | 'IfcRelFillsElement';
    from: string; to: string; physicalOrVirtualBoundary?: string | null; internalOrExternalBoundary?: string | null }[] };
export type DocumentRecord = { id: string; homeId: string; versionNumber: number; lifecycleStatus: string;
  graphReviewPending: number; ifcGuid?: string | null; fileName: string; documentType: string; drawingType: string; invoiceNumber: string;
  orderNumber: string; brand: string; model: string; purchaseDate: string; purchasePrice: string;
  sellerName: string; sellerAddress: string };
export type Association = { id: string; homeId: string; documentId: string; documentVersion: number;
  targetKind: 'IFC_SPACE' | 'DEVICE_GROUP' | 'IFC_OBJECT' | 'HA_DEVICE'; targetRef: string; confirmedBy: string; confirmedAt: string; sourceSystem?: string };
export type TaskDeviceLink = { targetRef: string; sourceTaskId: string; confirmedAt: string };
export type GraphTask = { homeId: string; id: string; title: string; status: 'open' | 'completed' | 'cancelled';
  dueDate: string; dueTime: string | null; timezone: string; revision: number; documentId: string | null;
  elements: { modelId: string; ifcGuid: string }[]; deviceLinks?: TaskDeviceLink[] };
export type LinkedElement = { modelId: string; ifcGuid: string; ifcClass: string; name: string };
export const queryKinds = ['SPACE_PROPERTIES', 'DOORS_FOR_SPACE', 'WINDOWS_FOR_SPACE', 'CONTACTS_FOR_OPENING', 'WALLS_IN_STOREY', 'DEVICES_IN_SPACE', 'DOCUMENTS_FOR_SPACE',
  'DOCUMENTS_FOR_GROUP', 'DOCUMENTS_FOR_OBJECT', 'TASKS_FOR_OBJECT', 'DOCUMENTS_FOR_TASK', 'PROJECT_SPACE_SUMMARY', 'WALL_PROPERTIES'] as const;
export type QueryKind = typeof queryKinds[number];
export type GraphErrorCode = 'INVALID_ARGUMENT' | 'NOT_FOUND' | 'FORBIDDEN' | 'SOURCE_STALE' | 'SOURCE_UNAVAILABLE' | 'RATE_LIMITED';
export class GraphError extends Error {
  readonly code: GraphErrorCode;
  constructor(code: GraphErrorCode) {
    super(code);
    this.code = code;
  }
}
export const limits = { nodes: 2000, edges: 5000, bytes: 1_500_000, snapshotBytes: 8_000_000, results: 50, hops: 3 } as const;
export function identity(homeId: string, ...parts: string[]) {
  if ([homeId, ...parts].some(part => !part || part.length > 512)) throw new GraphError('INVALID_ARGUMENT');
  return 'urn:twindeck:' + [homeId, ...parts].map(encodeURIComponent).join(':');
}
export async function sha256(value: string | ArrayBuffer) {
  const bytes = await crypto.subtle.digest('SHA-256', typeof value === 'string' ? new TextEncoder().encode(value) : value);
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}
