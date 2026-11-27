import { act, renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';
import { parseGraphField, serializeFlowGraph } from './flowGraphSerialization';
import { findFirstBranchingNodeId, validateMessageBlock } from './flowGraphValidation';
import useFlowEditorState from './useFlowEditorState';

it('round-trips graph fields and strips only node validation metadata', () => {
  const nodes = [{ id: 'start', position: { x: 1, y: 2 }, data: {
    _unsupported: true, _validationError: 'Invalid', _errorItemId: 'item', message: 'Hello',
  } }];
  const edges = [{ id: 'edge', source: 'start', target: 'end', sourceHandle: 'next-step' }];
  const saved = serializeFlowGraph(nodes, edges);

  expect(parseGraphField(saved.nodes_json)).toEqual([
    { id: 'start', position: { x: 1, y: 2 }, data: { message: 'Hello' } },
  ]);
  expect(parseGraphField(saved.edges_json)).toEqual(edges);
  expect(parseGraphField(edges)).toBe(edges);
  expect(nodes[0].data._errorItemId).toBe('item');
});

it('reports sequence branching and identifies a misplaced message block element', () => {
  expect(findFirstBranchingNodeId([{ id: 'start' }], [
    { source: 'start', target: 'a' }, { source: 'start', target: 'b' },
  ])).toBe('start');
  expect(validateMessageBlock({ items: [
    { id: 'quick', type: 'quickReplies' },
    { id: 'text', type: 'text' },
  ] })).toEqual({ error: expect.stringContaining('must be the last element'), itemId: 'quick' });
});

it('restores both nodes and edges when undoing and redoing', () => {
  const { result } = renderHook(() => useFlowEditorState());
  const first = [{ id: 'start', data: {} }];
  const second = [...first, { id: 'end', data: {} }];
  const edges = [{ id: 'edge', source: 'start', target: 'end' }];

  act(() => {
    result.current.pushHistory(first, []);
    result.current.pushHistory(second, edges);
    result.current.setNodes(second);
    result.current.setEdges(edges);
  });
  act(() => result.current.handleUndo());
  expect(result.current.nodes).toEqual(first);
  expect(result.current.edges).toEqual([]);
  act(() => result.current.handleRedo());
  expect(result.current.nodes).toEqual(second);
  expect(result.current.edges).toEqual(edges);
});
