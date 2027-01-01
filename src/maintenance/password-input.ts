import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { passwordProblems } from '../web/auth/passwords';
import { t } from '../web/i18n';

/** How a command takes a password: used by user:add, user:set-password and the seed. */

/** A refusal with its message for the operator; exit status 1. */
export class CommandRefused extends Error {}

export interface TerminalInput extends Readable {
  isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
}

/**
 * Reads one line. On a terminal nothing is echoed (raw mode, Backspace
 * works, Ctrl-C cancels); from a pipe it is the first line of stdin.
 */
export async function readSecretLine(
  input: TerminalInput,
  output: Writable,
  prompt: string,
): Promise<string> {
  if (!input.isTTY || !input.setRawMode) {
    const decoder = new StringDecoder('utf8');
    let text = '';
    for await (const chunk of input as AsyncIterable<Buffer | string>) {
      text += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      if (text.includes('\n')) break;
    }
    return text.split(/\r?\n/)[0];
  }

  output.write(prompt);
  input.setRawMode(true);
  input.setEncoding('utf8');
  input.resume();
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (error?: Error) => {
      input.off('data', onData);
      input.setRawMode!(false);
      input.pause();
      output.write('\n');
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n' || char === '\u0004') {
          return finish();
        }
        if (char === '\u0003') {
          return finish(new CommandRefused('Cancelled'));
        }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else value += char;
      }
    };
    input.on('data', onData);
  });
}

/**
 * A new password for an account: asked twice on a terminal (once from a
 * pipe), then held to the registration rules. Refuses with CommandRefused.
 */
export async function readNewPassword(
  input: TerminalInput,
  output: Writable,
): Promise<string> {
  const password = await readSecretLine(input, output, 'New password: ');
  if (input.isTTY) {
    const again = await readSecretLine(input, output, 'Repeat it: ');
    if (again !== password) {
      throw new CommandRefused(t('validation.PASSWORDS_MUST_MATCH'));
    }
  }
  const problems = passwordProblems(password);
  if (problems.length) {
    throw new CommandRefused(problems.map((key) => t(key)).join('. '));
  }
  return password;
}
