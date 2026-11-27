/** Stored category values shared by the library, batch editor and API. */
export const documentTypes: readonly string[] = [
  'Factuur', 'Bestelbevestiging', 'Handleiding', 'Garantiebewijs', 'Foto', 'Tekening',
  'Aankoopinformatie', 'Tekstdocument', 'Spreadsheet', 'Rapport', 'Overig', 'Onbekend',
];

/** Accept older clients and stored metadata without creating duplicate categories. */
export const documentTypeAliases: Readonly<Record<string, string>> = {
  "Foto's": 'Foto',
  'Foto’s': 'Foto',
  Tekeningen: 'Tekening',
  'Aankoop informatie': 'Aankoopinformatie',
};

export function normalizeDocumentType(value: string): string {
  const type = value.trim();
  return Object.hasOwn(documentTypeAliases, type) ? documentTypeAliases[type] : type;
}
