export function parseGraphField(value) {
  return typeof value === 'string' ? JSON.parse(value) : (value || []);
}

export function serializeFlowGraph(nodes, edges) {
  return {
    nodes_json: JSON.stringify(nodes.map((node) => {
      const { _unsupported, _validationError, _errorItemId, ...data } = node.data;
      return { ...node, data };
    })),
    edges_json: JSON.stringify(edges),
  };
}
