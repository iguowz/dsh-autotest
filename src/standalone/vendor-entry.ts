// 独立浏览器 UI 的本地运行时：把 React 及 JSX runtime 打包进单独 vendor，
// 使 dsh-autotest 面板无需 DSH 宿主模块表即可运行。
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
