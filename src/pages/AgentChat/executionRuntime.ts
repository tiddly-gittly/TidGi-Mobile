import { MobileRemoteExecutionAdapter, type MobileRemoteExecutionAdapterOptions } from './remoteExecutionAdapter';

const runtimes = new Map<string, MobileRemoteExecutionAdapter>();

/** Runs belong to the application, not a mounted conversation screen. */
export function getMobileExecutionRuntime(options: MobileRemoteExecutionAdapterOptions) {
  let runtime = runtimes.get(options.localPeerId);
  if (!runtime) {
    runtime = new MobileRemoteExecutionAdapter(options);
    runtimes.set(options.localPeerId, runtime);
  }
  return runtime;
}
