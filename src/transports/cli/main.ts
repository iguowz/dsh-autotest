#!/usr/bin/env node
import process from 'node:process';
import { createLocalRuntime } from '../../startup/local-runtime.js';
import { runCli } from './run-case.js';
import type { CliRuntimeRequest } from './run-case.js';
import { runMcpServe } from './run-mcp.js';
import { runDoctor } from './run-doctor.js';
import { runIntegrate } from './run-integrate.js';
import { runUi } from './run-ui.js';
import { runWebPlayground } from './web-playground.js';

const controller = new AbortController();
const onSigint = (): void => {
  if (!controller.signal.aborted) controller.abort(new Error('SIGINT'));
};
process.once('SIGINT', onSigint);
process.once('SIGTERM', onSigint);

try {
  const argv = process.argv.slice(2);
  const createRuntime = async (request: CliRuntimeRequest) => {
    const runtime = await createLocalRuntime(request.config, {
      workspace_root: process.cwd(),
      ...(request.data_dir !== undefined ? { data_dir: request.data_dir } : {}),
    });
    return { engine: runtime.engine, close: runtime.close };
  };
  process.exitCode =
    argv[0] === 'mcp-serve'
      ? await runMcpServe(argv.slice(1), {
          signal: controller.signal,
          createRuntime: async (request) => {
            const runtime = await createLocalRuntime(request.config, {
              workspace_root: process.cwd(),
              mcp_bridge_hosted: true,
              ...(request.data_dir !== undefined ? { data_dir: request.data_dir } : {}),
            });
            return { engine: runtime.engine, close: runtime.close };
          },
        })
      : argv[0] === 'doctor'
        ? await runDoctor(argv.slice(1), { env: process.env })
        : argv[0] === 'integrate'
          ? await runIntegrate(argv.slice(1))
          : argv[0] === 'ui'
            ? await runUi(argv.slice(1), undefined, controller.signal)
            : argv[0] === 'web-playground'
              ? await runWebPlayground(argv.slice(1), { signal: controller.signal })
              : await runCli(argv, {
                  signal: controller.signal,
                  createRuntime,
                });
} finally {
  process.removeListener('SIGINT', onSigint);
  process.removeListener('SIGTERM', onSigint);
}
