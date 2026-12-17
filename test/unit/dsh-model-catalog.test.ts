import { describe, expect, it } from 'vitest';
import { AutomationError } from '../../src/contracts/errors.js';
import { DshLocalModelCatalog, type DshSettingsLike } from '../../src/optional/local-ai/dsh-model-catalog.js';
import type { DshLlmRuntimeLike } from '../../src/optional/local-ai/dsh-llm-port.js';
import {
  bindingIsAvailable,
  defaultBindingFromCatalog,
  parseLocalModelBinding,
  validateModelBindingInput,
  type LocalModelBinding,
} from '../../src/optional/local-ai/model-selection.js';
import type { DshLocalProviderOption } from '../../src/optional/local-ai/dsh-model-catalog.js';

function runtime(partial: Record<string, unknown>): DshLlmRuntimeLike {
  return partial as unknown as DshLlmRuntimeLike;
}

describe('DSH local model catalog', () => {
  it('lists only loopback providers from declared defaults, deduplicates models and skips failed catalogs', async () => {
    const calls: string[] = [];
    const catalog = new DshLocalModelCatalog(
      runtime({
        listConfigurableProviders: () => [
          { provider: 'gatewayLocal', defaultBaseURL: 'http://127.0.0.1:9000/v1' },
          { provider: 'gatewayRemote', defaultBaseURL: 'https://remote.example.com/v1' },
          { provider: 'missingUrl' },
          { provider: 123 },
          null,
        ],
        listProviders: () => [
          { id: 'gatewayLocal', name: '' },
          { id: 'gatewayRemote', name: 'Remote' },
          { id: 'unsloth' },
          { id: '' },
          null,
        ],
        listModels: async (provider: string) => {
          calls.push(provider);
          if (provider === 'gatewayLocal') {
            return [
              { id: 'm1', name: 'Model One', inputModalities: ['text', 'image'] },
              { id: 'm1', name: 'duplicate' },
              { id: '' },
              { id: 'm2' },
              null,
            ];
          }
          throw new Error('catalog unavailable');
        },
      }),
      null,
    );
    const listed = await catalog.list();
    expect(listed.providers).toEqual([
      {
        id: 'gatewayLocal',
        name: 'gatewayLocal',
        endpoint_label: 'http://127.0.0.1:9000',
        models: [
          { id: 'm1', name: 'Model One', vision: true },
          { id: 'm2', name: 'm2', vision: false },
        ],
      },
    ]);
    expect(calls).toEqual(['gatewayLocal', 'unsloth']);
  });

  it('falls back to known local provider ids when settings or configurable discovery fails', async () => {
    const thrownSettings: DshSettingsLike = {
      describe: () => {
        throw new Error('settings unavailable');
      },
    };
    const catalog = new DshLocalModelCatalog(
      runtime({
        listConfigurableProviders: () => {
          throw new Error('discovery unavailable');
        },
        listProviders: () => [{ id: 'unsloth' }, { id: 'remote' }],
        listModels: async (provider: string) => [{ id: `${provider}-model` }],
      }),
      thrownSettings,
    );
    expect(await catalog.list()).toEqual({
      providers: [
        {
          id: 'unsloth',
          name: 'unsloth',
          endpoint_label: null,
          models: [{ id: 'unsloth-model', name: 'unsloth-model', vision: false }],
        },
      ],
    });
  });

  it('reads loopback baseURL only from well-formed settings provider entries', async () => {
    const catalog = new DshLocalModelCatalog(
      runtime({
        listProviders: () => [{ id: 'customLocal' }, { id: 'badUrl' }, { id: 'noUrl' }, { id: 'nonObject' }],
        listModels: async (provider: string) => [{ id: `${provider}-model` }],
      }),
      {
        describe: () => [
          null,
          { ns: 'other', value: { providers: 'not-object' } },
          { ns: 'llm-pi-ai', value: null },
          {
            ns: 'llm-pi-ai',
            value: {
              providers: {
                customLocal: { baseURL: 'http://localhost:1234/v1' },
                badUrl: { baseURL: 'not a valid url' },
                noUrl: {},
                nonObject: 7,
              },
            },
          },
        ],
      },
    );
    const listed = await catalog.list();
    expect(listed.providers.map((provider) => provider.id)).toEqual(['customLocal']);
    expect(listed.providers[0]?.endpoint_label).toBe('http://localhost:1234');
  });

  it('returns an empty list when the LLM runtime throws or has no usable models', async () => {
    const throwing = new DshLocalModelCatalog(
      runtime({
        listProviders: () => {
          throw new Error('runtime unavailable');
        },
      }),
    );
    expect(await throwing.list()).toEqual({ providers: [] });
    const empty = new DshLocalModelCatalog(
      runtime({
        listProviders: () => [{ id: 'unsloth' }],
        listModels: async () => [],
      }),
    );
    expect(await empty.list()).toEqual({ providers: [] });
  });
});

describe('local model selection helpers', () => {
  const providers: DshLocalProviderOption[] = [
    {
      id: 'unsloth',
      name: 'Unsloth',
      endpoint_label: 'http://127.0.0.1:8888',
      models: [
        { id: 'text-model', name: 'Text', vision: false },
        { id: 'vision-model', name: 'Vision', vision: true },
      ],
    },
  ];

  it('parses only complete stored bindings and defaults to the first text model', () => {
    expect(parseLocalModelBinding(null)).toBeNull();
    expect(parseLocalModelBinding('')).toBeNull();
    expect(parseLocalModelBinding('{')).toBeNull();
    expect(parseLocalModelBinding('null')).toBeNull();
    expect(parseLocalModelBinding('[]')).toBeNull();
    expect(parseLocalModelBinding('{}')).toBeNull();
    expect(parseLocalModelBinding('{"provider":"unsloth"}')).toBeNull();
    expect(parseLocalModelBinding('{"provider":"unsloth","model":"text-model"}')).toEqual({
      provider: 'unsloth',
      model: 'text-model',
      vision_model: null,
    });
    expect(
      parseLocalModelBinding('{"provider":"unsloth","model":"text-model","vision_model":"vision-model"}'),
    ).toEqual({ provider: 'unsloth', model: 'text-model', vision_model: 'vision-model' });
    expect(defaultBindingFromCatalog([])).toBeNull();
    expect(defaultBindingFromCatalog(providers)).toEqual({
      provider: 'unsloth',
      model: 'text-model',
      vision_model: null,
    });
  });

  it('validates binding availability against provider and model catalogs', () => {
    const valid: LocalModelBinding = { provider: 'unsloth', model: 'text-model', vision_model: null };
    expect(bindingIsAvailable(valid, providers)).toBe(true);
    expect(bindingIsAvailable({ ...valid, vision_model: 'vision-model' }, providers)).toBe(true);
    expect(bindingIsAvailable({ ...valid, provider: 'other' }, providers)).toBe(false);
    expect(bindingIsAvailable({ ...valid, model: 'missing' }, providers)).toBe(false);
    expect(bindingIsAvailable({ ...valid, vision_model: 'missing' }, providers)).toBe(false);
  });

  it('rejects malformed provider/model/vision fields before persistence', () => {
    const base = { provider: 'unsloth', model: 'text-model' };
    expect(validateModelBindingInput(base, providers)).toEqual({
      provider: 'unsloth',
      model: 'text-model',
      vision_model: null,
    });
    expect(validateModelBindingInput({ ...base, vision_model: '' }, providers).vision_model).toBeNull();
    expect(validateModelBindingInput({ ...base, vision_model: null }, providers).vision_model).toBeNull();
    expect(validateModelBindingInput({ ...base, vision_model: 'vision-model' }, providers).vision_model).toBe(
      'vision-model',
    );
    for (const bad of [
      { ...base, extra: true },
      { provider: '', model: 'text-model' },
      { provider: 'unsloth', model: '' },
      { ...base, vision_model: 3 },
      { ...base, vision_model: 'missing' },
    ]) {
      expect(() => validateModelBindingInput(bad as Record<string, unknown>, providers)).toThrow(
        AutomationError,
      );
    }
  });
});
