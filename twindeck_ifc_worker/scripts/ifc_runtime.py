"""Select one pinned native library before importing any IfcOpenShell modules."""
from pathlib import Path
import re
import subprocess
import sys

PRIMARY = "0.9.0.post1"
FALLBACK = "0.8.5"
PRIMARY_SCHEMAS = {"IFC2X3", "IFC4", "IFC4X3_ADD2"}
FALLBACK_SCHEMAS = {"IFC4X1", "IFC4X2", "IFC4X3", "IFC4X3_TC1", "IFC4X3_ADD1"}
HEADER_LIMIT = 1024 * 1024

# Read complete STEP statements. A semicolon or FILE_SCHEMA inside a comment,
# FILE_DESCRIPTION or quoted filename must never control runtime selection.
_TOKEN = re.compile(rb"/\*.*?\*/|/\*|'[^']*'|'|[^/';]+|;|/", re.S)
_SCHEMA = re.compile(rb"FILE_SCHEMA\s*\(\s*\(\s*'([A-Z0-9_]+)'\s*\)\s*\)", re.I)


def detect_schema(header):
    start = [b"ISO-10303-21", b"HEADER"]
    statement = bytearray()
    schema = None
    for token in _TOKEN.finditer(header[:HEADER_LIMIT].removeprefix(b"\xef\xbb\xbf")):
        part = token.group()
        if part in (b"/*", b"'"):
            raise ValueError("Unterminated IFC header comment or string")
        if part != b";":
            statement.extend(b" " if part.startswith(b"/*") else part)
            continue
        line = bytes(statement).strip()
        statement.clear()
        if start:
            if line.upper() != start.pop(0):
                raise ValueError("Expected IFC STEP header")
        elif line.upper() == b"ENDSEC":
            if schema:
                return schema
            break
        elif line.upper().startswith(b"DATA"):
            raise ValueError("Unexpected DATA in IFC header")
        elif line.upper().startswith(b"FILE_SCHEMA"):
            match = _SCHEMA.fullmatch(line)
            if not match or schema:
                raise ValueError("Invalid or ambiguous IFC schema")
            schema = match[1].decode("ascii").upper()
            if schema not in PRIMARY_SCHEMAS | FALLBACK_SCHEMAS:
                raise ValueError("Unsupported IFC schema")
    raise ValueError("Missing or incomplete IFC header within the first MiB")


def file_schema(source):
    with Path(source).open("rb") as stream:
        return detect_schema(stream.read(HEADER_LIMIT))


def version_for(schema):
    if schema in PRIMARY_SCHEMAS:
        return PRIMARY
    if schema in FALLBACK_SCHEMAS:
        return FALLBACK
    raise ValueError("Unsupported IFC schema")


def activate(version):
    if version == FALLBACK:
        target = Path(sys.prefix) / "ifc085"
        if not (target / "ifcopenshell" / "__init__.py").is_file():
            raise RuntimeError("Missing IfcOpenShell 0.8.5 fallback in the Python environment (ifc085)")
        sys.path.insert(0, str(target))
    import ifcopenshell
    if ifcopenshell.version != version:
        raise RuntimeError(f"Expected IfcOpenShell {version}, found {ifcopenshell.version}")


if __name__ == "__main__":
    # Native modules cannot safely be unloaded or exchanged in a live process.
    if len(sys.argv) == 1:
        for version in (PRIMARY, FALLBACK):
            subprocess.run([sys.executable, __file__, version], check=True)
    else:
        activate(sys.argv[1])
        import ifcopenshell.geom
        import ifcopenshell.util.shape
        print(f"IfcOpenShell {ifcopenshell.version} OK")
