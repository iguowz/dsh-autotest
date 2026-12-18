import { describe, expect, it } from 'vitest';
import { validateEndpointSettings } from '../../src/core/endpoint-settings.js';

describe('workbench endpoint settings', () => {
  const current = {
    uiautodev_endpoint: 'http://127.0.0.1:33299',
    appium_url: 'http://127.0.0.1:4723',
    wda_url: 'http://127.0.0.1:8100',
  };
  it('accepts https and loopback http and normalizes trailing slash', () => {
    expect(
      validateEndpointSettings(
        { appium_url: 'https://appium.example.com/', wda_url: 'http://localhost:8101/' },
        current,
      ),
    ).toEqual({
      uiautodev_endpoint: 'http://127.0.0.1:33299',
      appium_url: 'https://appium.example.com',
      wda_url: 'http://localhost:8101',
    });
  });
  it('rejects remote plain http, credentials, query/hash and unknown keys', () => {
    expect(() => validateEndpointSettings({ appium_url: 'http://192.168.1.2:4723' }, current)).toThrow(
      /非回环/,
    );
    expect(() => validateEndpointSettings({ wda_url: 'https://user:pass@example.com' }, current)).toThrow(
      /凭据/,
    );
    expect(() =>
      validateEndpointSettings({ uiautodev_endpoint: 'http://localhost:33299/?token=x' }, current),
    ).toThrow(/query/);
    expect(() => validateEndpointSettings({ evil: 'http://127.0.0.1:1' }, current)).toThrow(/未知字段/);
  });
});
