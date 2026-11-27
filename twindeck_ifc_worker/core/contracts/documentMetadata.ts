import { normalizeDocumentType } from './documentTypes';

export const legacyMetadataFields = ['documentType', 'invoiceNumber', 'orderNumber', 'brand', 'model',
  'purchaseDate', 'purchasePrice', 'sellerName', 'sellerAddress'] as const;
export const additionalMetadataFields = [
  'orderDate', 'orderedItems', 'manualType', 'models', 'warrantyProvider', 'warrantyNumber', 'serialNumber',
  'coverageStartDate', 'coverageEndDate', 'dateTaken', 'caption', 'drawingNumber', 'drawingType',
  'documentDate', 'description', 'reportType', 'issuer', 'reportDate', 'outcome',
] as const;
export const metadataFields = [...legacyMetadataFields, ...additionalMetadataFields] as const;
export type AdditionalMetadataField = typeof additionalMetadataFields[number];
export type MetadataField = typeof metadataFields[number];
export type MetadataPatch = Partial<Record<MetadataField, string>>;
export const metadataLabels: Record<MetadataField, string> = {
  documentType: 'Document type', invoiceNumber: 'Invoice number', orderNumber: 'Order number',
  brand: 'Brand', model: 'Model', purchaseDate: 'Purchase date', purchasePrice: 'Purchase price',
  sellerName: 'Supplier', sellerAddress: 'Supplier address',
  orderDate: 'Order date', orderedItems: 'Ordered items', manualType: 'Manual type', models: 'Models',
  warrantyProvider: 'Warranty provider', warrantyNumber: 'Certificate or registration number', serialNumber: 'Covered serial number',
  coverageStartDate: 'Coverage start date', coverageEndDate: 'Coverage end date',
  dateTaken: 'Date taken', caption: 'Caption', drawingNumber: 'Drawing or sheet number', drawingType: 'Drawing type',
  documentDate: 'Document date', description: 'Description', reportType: 'Report type', issuer: 'Issuer',
  reportDate: 'Report date', outcome: 'Outcome',
};

const datedDescription = ['documentDate', 'description'] as const;
const fieldsByType: Readonly<Record<string, readonly MetadataField[]>> = {
  Factuur: legacyMetadataFields.slice(1),
  Bestelbevestiging: ['orderDate', 'orderedItems', 'sellerName'],
  Handleiding: ['manualType', 'brand', 'models'],
  Garantiebewijs: ['warrantyProvider', 'warrantyNumber', 'serialNumber', 'coverageStartDate', 'coverageEndDate'],
  Foto: ['dateTaken', 'caption'],
  Tekening: ['drawingNumber', 'drawingType'],
  Aankoopinformatie: datedDescription,
  Tekstdocument: datedDescription,
  Spreadsheet: datedDescription,
  Overig: datedDescription,
  Rapport: ['reportType', 'issuer', 'reportDate', 'outcome'],
};

export function metadataFieldsForType(type: string): readonly MetadataField[] {
  const canonical = normalizeDocumentType(type);
  return Object.hasOwn(fieldsByType, canonical) ? fieldsByType[canonical] : [];
}

export const metadataDateFields: ReadonlySet<MetadataField> = new Set([
  'purchaseDate', 'orderDate', 'coverageStartDate', 'coverageEndDate', 'dateTaken', 'documentDate', 'reportDate',
]);
export const drawingTypeChoices = { plan: 'Plan', section: 'Section', facade: 'Facade', detail: 'Detail', schematic: 'Schematic' } as const;
export type DrawingType = keyof typeof drawingTypeChoices;
export function isDrawingType(value: unknown): value is DrawingType {
  return typeof value === 'string' && Object.hasOwn(drawingTypeChoices, value);
}
export const metadataChoices: Partial<Record<MetadataField, Readonly<Record<string, string>>>> = {
  manualType: { user: 'User', installation: 'Installation', service: 'Service' },
  drawingType: drawingTypeChoices,
  reportType: { inspection: 'Inspection', maintenance: 'Maintenance', assessment: 'Assessment', energy: 'Energy' },
};

export type OrderedItem = { code: string; quantity: string };
export const maxOrderedItems = 100;
export const maxOrderedItemsLength = 16000;

export function parseOrderedItems(value?: string): OrderedItem[] {
  if (!value) return [];
  try {
    const items: unknown = JSON.parse(value);
    if (!Array.isArray(items)) return [];
    return items.filter((item): item is OrderedItem =>
      !!item && typeof item.code === 'string' && typeof item.quantity === 'string');
  } catch { return []; }
}
