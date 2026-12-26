export type ModelVersionFamilies = Readonly<Record<string, string>>;

export type IfcDeviceReference = {
  guid: string;
  modelId: string;
  sourceModelId?: string;
  sourceModelFamilyId?: string;
};

export const ifcSourceModelId = (id: string) => id.replace(/^cloud-/, '');

export function ifcModelFamily(sourceModelId: string | undefined, families?: ModelVersionFamilies) {
  const id = sourceModelId && ifcSourceModelId(sourceModelId);
  return id && families && Object.hasOwn(families, id) ? families[id] : undefined;
}

type Target = { guid: string; sourceModelId?: string; expressId?: number };
export type IfcDeviceTargets<T extends Target> = readonly T[] | ReadonlyMap<string, readonly T[]>;
const authoredGuid = (guid: string) => guid.replace(/^([0-9A-Za-z_$]{22})-\d+$/, '$1');

export function indexIfcDeviceTargets<T extends Target>(targets: readonly T[]) {
  const index = new Map<string, T[]>();
  for (const target of targets) {
    const guid = authoredGuid(target.guid);
    const group = index.get(guid);
    if (group) group.push(target);
    else index.set(guid, [target]);
  }
  return index;
}

export function resolveIfcDeviceReference<T extends Target>(
  reference: IfcDeviceReference, targets: IfcDeviceTargets<T>, modelId: string, families?: ModelVersionFamilies,
  compatible: (target: T) => boolean = () => true,
): T | undefined {
  const recordedFamily = ifcModelFamily(reference.sourceModelId, families);
  if (recordedFamily && reference.sourceModelFamilyId && recordedFamily !== reference.sourceModelFamilyId) return;
  const family = reference.sourceModelFamilyId || recordedFamily;
  // Raw IFC parsing suffixes repeated GlobalIds with the Express ID.
  const guid = authoredGuid(reference.guid);
  const candidates = 'get' in targets ? targets.get(guid) || [] : targets;
  let match: T | undefined;
  for (const target of candidates) {
    if (target.guid !== guid && !(target.expressId !== undefined && target.guid === `${guid}-${target.expressId}`)) continue;
    const targetFamily = ifcModelFamily(target.sourceModelId, families);
    const sameModel = family
      ? family === targetFamily
      : reference.sourceModelId
        ? Boolean(target.sourceModelId && ifcSourceModelId(reference.sourceModelId) === ifcSourceModelId(target.sourceModelId))
        : reference.modelId === modelId;
    if (!sameModel) continue;
    if (match) return;
    match = target;
  }
  return match?.guid === reference.guid && compatible(match) ? match : undefined;
}

export function compatibleIfcDeviceClass(savedClass: string, currentClass: string): boolean {
  const canonical = (value: string) => value.toUpperCase().replace(/^(IFCDOOR|IFCWINDOW)STANDARDCASE$/, '$1');
  return canonical(savedClass) === canonical(currentClass);
}
