import { describe, expect, it } from 'vitest';
import { AutomationError } from '../../src/contracts/errors.js';
import type { EvidenceView } from '../../src/contracts/types.js';
import {
  ExplorerHttpHost,
  type ExplorerFetchRegistry,
  type ExplorerFetchRoute,
} from '../../src/optional/explorer/http-host.js';
import { createTestHarness, settle, type Harness } from '../support/engine-harness.js';

const BASE = '/api/automation/explorer';
const CONFIG = {
  features: { target_explorer_ui: true },
  session: { preview_ttl_ms: 300_000, idle_timeout_ms: 600_000 },
};

async function drive<T>(h: Harness, promise: Promise<T>, maxSteps = 240): Promise<T> {
  let done = false;
  let value: T | undefined;
  let failure: unknown;
  void promise.then(
    (result) => {
      value = result;
      done = true;
    },
    (error) => {
      failure = error;
      done = true;
    },
  );
  for (let i = 0; i < maxSteps && !done; i += 1) {
    await settle(8);
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
    if (!done) h.clock.advance(100);
  }
  if (!done) throw new Error('drive timed out');
  if (failure !== undefined) throw failure;
  return value as T;
}

const timelineCase = {
  dsl_version: 1,
  name: '证据时间线集成用例',
  target: 'android-fake-1',
  timeout_ms: 30_000,
  evidence: { screenshots: 'each_step', structures: 'on_failure', metrics: true },
  steps: [
    { action: 'wait_stable', quiet_ms: 50, timeout_ms: 5000 },
    { action: 'assert', that: 'element_exists', by: { type: 'id', value: 'btn_login' } },
    { action: 'metrics', scope: 'target', duration_ms: 200, timeout_ms: 5000 },
  ],
};

describe('独立证据详情：时间线元数据与单附件读取', () => {
  it('由真实报告生成按时间排序的图片/日志时间线，并支持仅读取单个附件', async () => {
    const h = await createTestHarness({ config: CONFIG });
    try {
      const result = await drive(
        h,
        h.engine.cases.run('parent-evidence', { case: timelineCase }, new AbortController().signal),
      );
      expect(result.status).toBe('passed');
      const evidence = await drive(
        h,
        h.engine.cases.getEvidence('parent-evidence', { case_id: result.case_id }),
      );
      expect(evidence.timeline_total).toBe(evidence.timeline?.length);
      const timeline = evidence.timeline!;
      const images = timeline.filter((item) => item.kind === 'image');
      const logs = timeline.filter((item) => item.kind === 'log');
      expect(images.length).toBeGreaterThanOrEqual(3);
      expect(logs.length).toBeGreaterThanOrEqual(3);
      for (let index = 1; index < timeline.length; index += 1) {
        expect(timeline[index]!.at_ms).toBeGreaterThanOrEqual(timeline[index - 1]!.at_ms);
      }
      for (const step of evidence.steps ?? []) {
        expect(typeof step.started_at_ms).toBe('number');
        expect(typeof step.finished_at_ms).toBe('number');
        expect(step.finished_at_ms!).toBeGreaterThanOrEqual(step.started_at_ms!);
      }
      // 首步 wait_stable 之前没有可用静止帧，因此第一张“执行前”截图可能来自后续步骤。
      const beforeShot = images.find((item) => item.phase === 'before');
      expect(beforeShot).toBeDefined();
      expect(beforeShot?.artifact_path).toMatch(/^steps\/\d{3}_before\.jpg$/);
      expect(
        evidence.artifacts?.items.some(
          (item) =>
            item.path === beforeShot!.artifact_path &&
            item.step === beforeShot!.step &&
            item.phase === 'before',
        ),
      ).toBe(true);
      // 同一份时间线中的步骤日志不携带附件路径，必须由已加载的脱敏步骤详情呈现。
      const stepLog = logs.find((item) => item.artifact_path === null && item.step === 2);
      expect(stepLog).toMatchObject({ status: 'passed', title: '步骤 2 · assert' });
      // 附件独立读取：只返回目标文件内容，大小与解码后的字节一致。
      const one = await drive(
        h,
        h.engine.cases.getEvidenceArtifact('parent-evidence', {
          case_id: result.case_id,
          path: beforeShot!.artifact_path!,
        }),
      );
      const bytes = Buffer.from(one.artifact.data_base64, 'base64');
      expect(one.artifact.path).toBe(beforeShot!.artifact_path);
      expect(one.artifact.media_type).toBe('image/jpeg');
      expect(bytes.length).toBe(one.artifact.bytes);
      expect([...bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
      expect(one).not.toHaveProperty('timeline');
      expect(one).not.toHaveProperty('steps');
      // 不存在于 manifest 的路径（包括穿越）统一拒绝，不读取任意文件。
      for (const badPath of ['steps/missing.jpg', '../report.json', '/etc/passwd']) {
        await expect(
          drive(
            h,
            h.engine.cases.getEvidenceArtifact('parent-evidence', {
              case_id: result.case_id,
              path: badPath,
            }),
          ),
        ).rejects.toMatchObject({ safe: { code: 'ARTIFACT_NOT_FOUND' } });
      }
      await expect(
        drive(
          h,
          h.engine.cases.getEvidenceArtifact('parent-evidence', {
            case_id: result.case_id,
            path: '',
          }),
        ),
      ).rejects.toBeInstanceOf(AutomationError);
    } finally {
      await h.close();
    }
  });

  it('HTTP /evidence 返回时间线；/evidence/artifact 独立读取且保持连接鉴权/旧接口兼容', async () => {
    const h = await createTestHarness({ config: CONFIG });
    try {
      const result = await drive(
        h,
        h.engine.cases.run('parent-evidence', { case: timelineCase }, new AbortController().signal),
      );
      const routes = new Map<string, ExplorerFetchRoute>();
      const registry: ExplorerFetchRegistry = {
        register(route) {
          routes.set(route.path, route);
          return () => {
            routes.delete(route.path);
          };
        },
      };
      const host = new ExplorerHttpHost({
        explorer: h.engine.explorer!,
        registry,
        config: h.config,
        clock: h.clock,
        idleTimeoutMs: 10_000,
      });
      const dispose = await host.start();
      type Json = { ok: boolean; data?: unknown; error?: { code: string } };
      const post = async <T = Record<string, unknown>>(
        path: string,
        body: unknown,
        connection?: string,
      ): Promise<{ status: number; json: { ok: boolean; data?: T; error?: { code: string } } }> => {
        const route = routes.get(`${BASE}${path}`)!;
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (connection !== undefined) headers['x-automation-connection'] = connection;
        const response = await drive(
          h,
          route.fetch(
            new Request(`http://127.0.0.1:3080${BASE}${path}`, {
              method: 'POST',
              headers,
              body: JSON.stringify(body),
            }),
          ),
        );
        return { status: response.status, json: (await drive(h, response.json())) as Json & { data?: T } };
      };
      try {
        const connected = await post<{ connection_id: string }>('/connect', {});
        const connectionId = connected.json.data!.connection_id;
        const evidence = await post<EvidenceView>('/evidence', { case_id: result.case_id }, connectionId);
        expect(evidence.status).toBe(200);
        expect(evidence.json.data?.timeline?.length).toBeGreaterThan(0);
        const image = evidence.json.data!.timeline!.find(
          (item) => item.kind === 'image' && item.artifact_path !== null,
        )!;
        expect(image).toBeDefined();
        const denied = await post('/evidence/artifact', {
          case_id: result.case_id,
          path: image.artifact_path,
        });
        expect(denied.status).toBe(403);
        expect(denied.json.error?.code).toBe('PERMISSION_DENIED');
        const missing = await post(
          '/evidence/artifact',
          { case_id: result.case_id, path: 'steps/missing.jpg' },
          connectionId,
        );
        expect(missing.status).toBe(404);
        expect(missing.json.error?.code).toBe('ARTIFACT_NOT_FOUND');
        const one = await post<{ artifact: { path: string; bytes: number; data_base64: string } }>(
          '/evidence/artifact',
          { case_id: result.case_id, path: image.artifact_path },
          connectionId,
        );
        expect(one.status).toBe(200);
        expect(one.json.data).not.toHaveProperty('timeline');
        expect(one.json.data?.artifact.path).toBe(image.artifact_path);
        expect(Buffer.from(one.json.data!.artifact.data_base64, 'base64').length).toBe(
          one.json.data!.artifact.bytes,
        );
        // 兼容旧调用方：/evidence + artifact_path 仍返回同样附件，但新 Client 使用独立接口。
        const legacy = await post<EvidenceView>(
          '/evidence',
          { case_id: result.case_id, artifact_path: image.artifact_path },
          connectionId,
        );
        expect(legacy.status).toBe(200);
        expect(legacy.json.data?.artifact?.path).toBe(image.artifact_path);
        expect(legacy.json.data?.artifact?.data_base64).toBe(one.json.data?.artifact.data_base64);
      } finally {
        await dispose();
      }
    } finally {
      await h.close();
    }
  });
});
