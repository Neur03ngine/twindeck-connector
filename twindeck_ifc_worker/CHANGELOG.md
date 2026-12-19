# TwinDeck IFC Worker

## 1.1.0

- Select IfcOpenShell 0.9.0.post1 for IFC2X3, IFC4 and IFC4X3_ADD2. Keep 0.8.5 for IFC4X1, IFC4X2, IFC4X3, IFC4X3_TC1 and IFC4X3_ADD1.
- Verify both libraries at startup and record the schema and runtime in new conversion manifests.
- Preserve indexed surface colours in new GLB files. Keep complete v11 files during background scans.
- Existing Home Assistant settings carry over. The first update builds both libraries into the worker image.
