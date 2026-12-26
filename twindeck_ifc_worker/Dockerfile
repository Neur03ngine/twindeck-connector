# The ARM64 0.9.0.post1 wheel links GLIBC_2.38 despite its manylinux_2_31 tag.
FROM node:24.19.0-trixie-slim AS runtime

WORKDIR /app
COPY local/renovation-worker/package.json local/renovation-worker/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY scripts/requirements-ifc-converter.txt scripts/requirements-ifc-fallback.txt scripts/ifc_runtime.py ./scripts/
RUN apt-get update \
    && apt-get install -y --no-install-recommends libgomp1 libegl1 libgl1 libsqlite3-0 python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/ifc \
    && /opt/ifc/bin/pip install --no-cache-dir --only-binary=:all: -r scripts/requirements-ifc-converter.txt \
    && /opt/ifc/bin/pip install --no-cache-dir --only-binary=:all: --no-deps --target /opt/ifc/ifc085 -r scripts/requirements-ifc-fallback.txt \
    && /opt/ifc/bin/python scripts/ifc_runtime.py

COPY scripts/renovation-worker.mjs scripts/prepare-private-models.mjs scripts/renovation-ifc.py scripts/convert_ifc.py scripts/ifc_textures.py scripts/extract_knowledge_graph.py ./scripts/
COPY scripts/lib/process-renovation-revision.mjs scripts/lib/prepare-private-model.mjs scripts/lib/ifc-graph-validation.mjs ./scripts/lib/
COPY core/graph/ifcPreparation.ts core/graph/projection.ts core/graph/contracts.ts core/graph/homeDoors.ts ./core/graph/
COPY core/contracts/deviceCategories.ts core/contracts/documentMetadata.ts core/contracts/documentTypes.ts core/contracts/ifcDeviceReference.ts ./core/contracts/

ENV NODE_ENV=production TWINDECK_IFC_PYTHON=/opt/ifc/bin/python TWINDECK_NATIVE_GRAPH_VALIDATOR=true

FROM runtime AS standalone
USER node
CMD ["node", "scripts/renovation-worker.mjs", "--watch"]

FROM runtime AS home-assistant
COPY local/renovation-worker/home-assistant/start.mjs ./
CMD ["node", "start.mjs", "--watch"]
