import type { IfcModel } from './contracts';
import { projectGraph } from './projection';

/** Validate trusted extracts and measure their additive contribution to the home graph. */
export async function projectIfcPreparation(homeId: string, model: IfcModel) {
  const graph = await projectGraph({ homeId, models: [model], instanceId: 'ifc-preparation', settingsRevision: 0,
    settings: { version: 1, areas: {}, devices: {}, aliases: {}, groups: [], timers: [] },
    documents: [], associations: [], discovery: { areas: [], registryDevices: [], registryEntities: [] }, states: [] });
  const encoder = new TextEncoder();
  const contribution = (rows: unknown[]) => rows.length ? encoder.encode(JSON.stringify(rows)).byteLength - 1 : 0;
  return { graph_projected_nodes: graph.nodes.length, graph_projected_edges: graph.edges.length,
    graph_projected_bytes: contribution(graph.nodes) + contribution(graph.edges) };
}
