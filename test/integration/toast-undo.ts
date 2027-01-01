import { expect } from 'vitest';
import { hxLocationPath, type TestApp, unescapeHtml } from './harness';

/**
 * A decision's landing page and the Undo its toast carries (#1394;
 * SavedToast's `data-undo-*`, src/web/layout/parts.tsx), then that Undo
 * tapped as public/js/toast.js taps it: an htmx post of its fields, which
 * the route answers with the page's own navigation and its toast said
 * through the status region. Used by agent-inbox.spec.ts and
 * agent-outfits.spec.ts, and by select-mode.spec.ts for the archive toast
 * (`toastId`).
 */
export async function undoFromToast(
  t: TestApp,
  landing: string,
  toastId = 'decision-toast',
): Promise<{
  action: string;
  fields: Record<string, string | string[]>;
  returnTo: string;
  path: string;
  said: string;
}> {
  const page = await t.inject({ method: 'GET', url: landing });
  expect(page.statusCode).toBe(200);
  const html = unescapeHtml(page.body);
  const toast = html.match(
    new RegExp(
      `<template id="${toastId}"[^>]*data-undo-action="([^"]+)"[^>]*data-undo-fields="(\\{[^}]*\\})"`,
    ),
  );
  expect(toast, `no Undo in the toast of ${landing}`).not.toBeNull();
  const [, action, fields] = toast!;
  const values = JSON.parse(fields) as Record<string, string | string[]>;
  const undo = await t.inject({
    method: 'POST',
    url: action,
    headers: { 'hx-request': 'true' },
    payload: values,
  });
  expect(undo.statusCode).toBe(200);
  return {
    action,
    fields: values,
    returnTo: String(values.returnTo),
    path: hxLocationPath(undo),
    said: String(undo.headers['hx-trigger']),
  };
}
