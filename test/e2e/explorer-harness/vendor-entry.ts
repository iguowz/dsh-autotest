// Test-only browser vendor bundle: exposes the same React runtime the DSH web
// shell provides to plugin bundles, so dist/client.js can be evaluated in a
// standalone Playwright page without installing the bundle into a profile.
import * as React from 'react';
import * as ReactDOM from 'react-dom';
import * as ReactDOMClient from 'react-dom/client';
import * as jsxRuntime from 'react/jsx-runtime';

(globalThis as unknown as { HarnessVendor?: unknown }).HarnessVendor = {
  React,
  ReactDOM,
  ReactDOMClient,
  jsxRuntime,
};
