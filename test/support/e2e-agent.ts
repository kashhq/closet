import { expect, type Page } from '@playwright/test';
import { SAME_ORIGIN } from './e2e-session';

/** The signed-in user's (`password` theirs) agent answers request `id` over MCP, with a token minted for it. */
export async function answerAsAgent(
  page: Page,
  password: string,
  id: number,
  answer: string,
) {
  const minted = await page.request.post('/auth/tokens', {
    data: { name: 'Review Claude', currentPassword: password, writes: 'on' },
    headers: SAME_ORIGIN,
  });
  const token = /closet_[A-Za-z0-9_-]{43}/.exec(await minted.text())![0];
  const answered = await page.request.post('/mcp', {
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json, text/event-stream',
    },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'answer_agent_request', arguments: { id, answer } },
    },
  });
  expect(answered.ok()).toBe(true);
}
