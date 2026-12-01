import { describe, expect, it } from 'vitest';
import { fromClient, fromServer } from './browser-proxy.js';

const init = (caps: object) =>
  JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { capabilities: caps } });

describe('fromClient', () => {
  it('strips the roots capability from initialize and keeps the rest', () => {
    const out = fromClient(init({ roots: { listChanged: true }, sampling: {} }));
    expect(out.reply).toBeNull();
    expect(JSON.parse(out.forward!).params.capabilities).toEqual({ sampling: {} });
    expect(JSON.parse(out.forward!).method).toBe('initialize');
  });

  it('answers a call to the code tool with an error and does not forward it', () => {
    const line = JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'browser_run_code_unsafe', arguments: { code: 'x' } },
    });
    const out = fromClient(line);
    expect(out.forward).toBeNull();
    expect(JSON.parse(out.reply!)).toMatchObject({ id: 7, error: { code: -32601 } });
  });

  it('forwards other calls and non-JSON lines untouched', () => {
    const call = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'browser_navigate' },
    });
    expect(fromClient(call)).toEqual({ forward: call, reply: null });
    expect(fromClient('not json')).toEqual({ forward: 'not json', reply: null });
  });
});

describe('fromServer', () => {
  it('removes the code tool from tools/list', () => {
    const line = JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      result: { tools: [{ name: 'browser_navigate' }, { name: 'browser_run_code_unsafe' }] },
    });
    expect(JSON.parse(fromServer(line)).result.tools).toEqual([{ name: 'browser_navigate' }]);
  });

  it('passes everything else through', () => {
    const line = JSON.stringify({ jsonrpc: '2.0', id: 4, result: { content: [] } });
    expect(fromServer(line)).toBe(line);
    expect(fromServer('x')).toBe('x');
  });
});
