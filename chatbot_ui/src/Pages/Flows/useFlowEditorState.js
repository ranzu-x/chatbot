import { useCallback, useRef } from 'react';
import { useEdgesState, useNodesState } from '@xyflow/react';

export default function useFlowEditorState() {
  const [nodes, setNodes, onNodesChange] = useNodesState([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState([]);
  const nodesRef = useRef(nodes);
  const edgesRef = useRef(edges);
  nodesRef.current = nodes;
  edgesRef.current = edges;

  // Undo / Redo history tracking
  const historyRef = useRef([]);
  const historyIndexRef = useRef(-1);
  const isHistoryAction = useRef(false);

  const pushHistory = useCallback((newNodes, newEdges) => {
    if (isHistoryAction.current) return;
    const nextHistory = historyRef.current.slice(0, historyIndexRef.current + 1);
    nextHistory.push({
      nodes: JSON.parse(JSON.stringify(newNodes)),
      edges: JSON.parse(JSON.stringify(newEdges)),
    });
    if (nextHistory.length > 30) nextHistory.shift();
    historyRef.current = nextHistory;
    historyIndexRef.current = nextHistory.length - 1;
  }, []);

  const handleUndo = useCallback(() => {
    if (historyIndexRef.current > 0) {
      isHistoryAction.current = true;
      historyIndexRef.current -= 1;
      const prevSnap = historyRef.current[historyIndexRef.current];
      if (prevSnap) {
        setNodes(prevSnap.nodes);
        setEdges(prevSnap.edges);
      }
      setTimeout(() => {
        isHistoryAction.current = false;
      }, 100);
    }
  }, [setNodes, setEdges]);

  const handleRedo = useCallback(() => {
    if (historyIndexRef.current < historyRef.current.length - 1) {
      isHistoryAction.current = true;
      historyIndexRef.current += 1;
      const nextSnap = historyRef.current[historyIndexRef.current];
      if (nextSnap) {
        setNodes(nextSnap.nodes);
        setEdges(nextSnap.edges);
      }
      setTimeout(() => {
        isHistoryAction.current = false;
      }, 100);
    }
  }, [setNodes, setEdges]);

  return {
    nodes, setNodes, onNodesChange, nodesRef,
    edges, setEdges, onEdgesChange, edgesRef,
    historyRef, historyIndexRef, pushHistory, handleUndo, handleRedo,
  };
}
