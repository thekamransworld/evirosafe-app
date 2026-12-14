// A simulated page for the tests that need one (no layout, no real browser). Import this before React.
import { JSDOM } from 'jsdom';

export const page: any = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://localhost/', pretendToBeVisual: true }).window;
const g = globalThis as any;
g.window = page;
g.document = page.document;
Object.defineProperty(globalThis, 'navigator', { value: page.navigator, configurable: true });
for (const k of ['HTMLElement', 'Node', 'Event', 'File', 'FormData']) g[k] = page[k];
g.IS_REACT_ACT_ENVIRONMENT = true;
// In a bundle React's act() cannot find Node's timers and opens a new MessageChannel per call; real ports keep Node running.
g.MessageChannel = class { port1: { onmessage: ((e: unknown) => void) | null } = { onmessage: null }; port2 = { postMessage: () => { setImmediate(() => this.port1.onmessage?.({})); } }; };
