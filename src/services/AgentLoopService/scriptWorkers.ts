import type { ScriptMessage, ScriptWorkerFactory } from 'memeloop/scripts';

type Command = { id: number; program: string } | { id: number; message: unknown } | { id: number; terminate: true };
type Response = { id: number; message: ScriptMessage } | { id: number; error: string; startupFailed?: boolean };
type Send = (command: Command) => void;

class WorkerStartupError extends Error {}

// The WebView is mounted only while there are active scripts. Each script has its own Worker.
let sequence = 0;
let send: Send | undefined;
const waiting: Command[] = [];
const observers = new Set<() => void>();
const active = new Map<number, { receive: (message: ScriptMessage) => void; fail: (error: Error) => void }>();

function dispatch(command: Command) {
  if (send) send(command);
  else waiting.push(command);
}

export const createMobileScriptWorker: ScriptWorkerFactory = (program, receive, fail) => {
  const id = ++sequence;
  active.set(id, { receive, fail });
  dispatch({ id, program });
  if (active.size === 1) {
    observers.forEach(notify => {
      notify();
    });
  }
  return {
    postMessage: message => {
      dispatch({ id, message });
    },
    terminate() {
      active.delete(id);
      send?.({ id, terminate: true });
      if (!active.size) {
        waiting.length = 0;
        observers.forEach(notify => {
          notify();
        });
      }
    },
  };
};

/** Keep the injected bridge until its actual WebView reports a startup failure. Never replay a script. */
export function createMobileScriptWorkerSession() {
  let available = true;
  const createWorker: ScriptWorkerFactory = (program, receive, fail) =>
    createMobileScriptWorker(program, receive, error => {
      if (error instanceof WorkerStartupError) available = false;
      fail(error);
    });
  return { createWorker, available: () => available };
}

export const scriptWorkers = {
  subscribe: (notify: () => void) => {
    observers.add(notify);
    return () => observers.delete(notify);
  },
  running: () => active.size > 0,
  connect(post: Send) {
    send = post;
    for (const command of waiting.splice(0)) if (active.has(command.id)) post(command);
  },
  disconnect: () => {
    send = undefined;
    for (const worker of active.values()) worker.fail(new Error('Script worker host stopped'));
  },
  loadFailed: () => {
    send = undefined;
    for (const worker of active.values()) worker.fail(new WorkerStartupError('Script worker host failed to load'));
  },
  receive(data: string) {
    const reply = JSON.parse(data) as Response;
    const worker = active.get(reply.id);
    if ('error' in reply) worker?.fail(reply.startupFailed ? new WorkerStartupError(reply.error) : new Error(reply.error));
    else worker?.receive(reply.message);
  },
};
