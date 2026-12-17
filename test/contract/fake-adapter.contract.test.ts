import { runAdapterContractSuite } from '../../src/adapters/contract-suite.js';
import { FakeAdapter } from '../support/fakes.js';

runAdapterContractSuite({
  name: 'FakeAdapter reference contract',
  adapterFactory: () => new FakeAdapter(),
  forbidAtomic: true,
  capabilities: [
    'screenshot',
    'ui_tree',
    'input',
    'gesture',
    'text_input',
    'set_text',
    'key_events',
    'launch',
    'foreground_app',
    'coordinate_transform',
    'metrics',
  ],
  fixtures: {
    timeout_ms: 3000,
    actCommand: ({ target, session, capture }) => ({
      cmd_id: 'contract-fake-click-1',
      target_id: target.target_id,
      session_id: session.session_id,
      epoch: capture.epoch,
      lease_id: 'contract-lease',
      fence: 1,
      action: 'click',
      target: {
        kind: 'element',
        binding: {
          ref: `e${capture.seq}-1`,
          target_id: target.target_id,
          session_id: session.session_id,
          epoch: capture.epoch,
          frame_seq: capture.seq,
          tree_hash: 'contract-tree-hash',
        },
        node_id: 'n-button',
        locator: { type: 'id', value: 'btn_login' },
        frame_path: ['main'],
        bounds_capture: { x: 8, y: 8, w: 40, h: 20 },
        coordinate_model_id: capture.coordinate_model.model_id,
        geometry_digest: capture.coordinate_model.geometry_digest,
      },
      params: { button: 'left', count: 1 },
      wait: { stable: false, quiet_ms: 0, timeout_ms: 100 },
      dispatch: { attempt: 1, dispatched_at_mono_ms: 0 },
      expected_geometry_digest: capture.coordinate_model.geometry_digest,
    }),
  },
});
