import { AppState, type AppStateStatus } from 'react-native';

import { loadCloudConfig } from './cloudConfig';
import { deviceNetworkService } from './index';

interface DeviceNetworkRuntimeAppState {
  currentState: AppStateStatus;
  addEventListener(event: 'change', listener: (state: AppStateStatus) => void): { remove(): void };
}

interface DeviceNetworkRuntimeService {
  configureCloud(config: Awaited<ReturnType<typeof loadCloudConfig>>): Promise<void>;
  scheduleCloudRecovery(reason: 'app-foreground'): void;
  start(): Promise<void>;
  setConversationSyncActive(active: boolean): void;
}

export interface DeviceNetworkRuntimeDependencies {
  appState?: DeviceNetworkRuntimeAppState;
  loadConfig?: typeof loadCloudConfig;
  service?: DeviceNetworkRuntimeService;
}

/** Loads persisted settings before network startup and reconnects on foreground. */
export async function initializeDeviceNetworkRuntime(dependencies: DeviceNetworkRuntimeDependencies = {}): Promise<() => void> {
  const appState = dependencies.appState ?? AppState;
  const loadConfig = dependencies.loadConfig ?? loadCloudConfig;
  const service = dependencies.service ?? deviceNetworkService;
  let previousState: AppStateStatus = appState.currentState;
  const subscription = appState.addEventListener('change', (nextState) => {
    service.setConversationSyncActive(nextState === 'active');
    if (nextState === 'active' && previousState !== 'active') {
      service.scheduleCloudRecovery('app-foreground');
    }
    previousState = nextState;
  });
  try {
    const cloudConfig = await loadConfig();
    await service.configureCloud(cloudConfig);
    await service.start();
  } catch (error) {
    // Keep the lifecycle and retry loop installed if startup fails. A later
    // successful start from settings must not require remounting the app.
    console.warn('[DeviceNetworkService] initial startup failed', error);
  }
  service.setConversationSyncActive(appState.currentState === 'active');
  return () => {
    service.setConversationSyncActive(false);
    subscription.remove();
  };
}
