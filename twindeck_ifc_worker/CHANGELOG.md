# TwinDeck IFC Worker

## 1.1.2

- Check for unprepared models without fetching the full inventory every 30 seconds. Keep periodic reconciliation and version 11 compatibility.
- Back off idle renovation checks up to two minutes and resume promptly after work.
- Include the current TwinDeck IFC graph validator and its device reference dependency.

## 1.1.1

- Keep rooms and relationships available for private IFC models that have no shape representations. Existing room labels are preserved.
- Continue to report conversion failures when a model contains representations that cannot be rendered.
- Distinguish download errors from missing or mismatched file sizes. Log a short model reference to help identify repeated failures without exposing the private filename.

## 1.1.0

- Select IfcOpenShell 0.9.0.post1 for IFC2X3, IFC4 and IFC4X3_ADD2. Keep 0.8.5 for IFC4X1, IFC4X2, IFC4X3, IFC4X3_TC1 and IFC4X3_ADD1.
- Verify both libraries at startup and record the schema and runtime in new conversion manifests.
- Preserve indexed surface colours in new GLB files. Keep complete v11 files during background scans.
- Existing Home Assistant settings carry over. The first update builds both libraries into the worker image.
