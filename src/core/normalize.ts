import type { NormalizedStructure, RawNode, RawStructure, SnapshotNode } from '../contracts/raw.js';
import type { ElementLocator, Rect } from '../contracts/types.js';

function isFiniteRect(rect: Rect): boolean {
  return (
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.w) &&
    Number.isFinite(rect.h) &&
    rect.w >= 0 &&
    rect.h >= 0
  );
}

function derivedLocator(node: RawNode, index: number): ElementLocator {
  if (node.accessibility_id) return { type: 'accessibility_id', value: node.accessibility_id };
  if (node.resource_id) return { type: 'id', value: node.resource_id };
  if (node.test_id) return { type: 'test_id', value: node.test_id };
  if (node.dom_id) return { type: 'id', value: node.dom_id };
  return { type: 'xpath', value: node.xpath ?? `/node()[${index + 1}]` };
}

/**
 * Normalizes an adapter's raw structure into snapshot nodes. The raw fields are
 * retained only inside the core; the Redactor constructs the SafeTree from the
 * same ordering so indices/refs remain aligned.
 */
export function normalizeStructure(structure: RawStructure, captureSeq: number): NormalizedStructure {
  const nodes: SnapshotNode[] = [];
  for (let index = 0; index < structure.nodes.length; index += 1) {
    const raw = structure.nodes[index]!;
    if (!raw.node_id || typeof raw.node_id !== 'string') throw new Error('raw node missing node_id');
    if (!isFiniteRect(raw.bounds)) throw new Error('raw node bounds invalid');
    const locator = raw.locator ?? derivedLocator(raw, index);
    const clone: SnapshotNode = {
      ...raw,
      frame_path: [...raw.frame_path],
      bounds: { ...raw.bounds },
      locator,
    };
    if (raw.bounds_local) clone.bounds_local = { ...raw.bounds_local };
    if (!clone.xpath && locator.type === 'xpath') clone.xpath = locator.value;
    nodes.push(clone);
  }
  return {
    backend: structure.backend,
    structure_schema_version: structure.structure_schema_version,
    nodes,
    frames: structure.frames.map((frame) => ({
      ...frame,
      frame_path: [...frame.frame_path],
      bounds: { ...frame.bounds },
    })),
    facts: { ...structure.facts },
    capture_seq: captureSeq,
    raw_fingerprint: '',
    truncated: Boolean(structure.truncated && Object.values(structure.truncated).some(Boolean)),
  };
}

export interface RefTable {
  refByNodeId: Map<string, string>;
  nodeIdByRef: Map<string, string>;
  indexByRef: Map<string, number>;
}

export function buildRefTable(nodes: readonly SnapshotNode[], seq: number): RefTable {
  const refByNodeId = new Map<string, string>();
  const nodeIdByRef = new Map<string, string>();
  const indexByRef = new Map<string, number>();
  nodes.forEach((node, index) => {
    const ref = `e${seq}-${index + 1}`;
    refByNodeId.set(node.node_id, ref);
    nodeIdByRef.set(ref, node.node_id);
    indexByRef.set(ref, index);
  });
  return { refByNodeId, nodeIdByRef, indexByRef };
}
