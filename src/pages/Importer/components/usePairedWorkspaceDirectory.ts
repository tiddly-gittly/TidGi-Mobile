import { useIsFocused } from '@react-navigation/native';
import type { Device } from 'memeloop/device-network';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { loadRemoteWorkspaceDirectory, type RemoteWorkspaceEntry } from '../../../services/WorkspaceDirectoryService';

export function usePairedWorkspaceDirectory(desktops: Device[], paused: boolean) {
  const focused = useIsFocused();
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  const [peerId, setPeerId] = useState('');
  const [entries, setEntries] = useState<RemoteWorkspaceEntry[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const request = useRef<AbortController | undefined>(undefined);
  const retry = useRef({ failures: 0, next: 0 });
  const visible = focused && foreground;
  const active = visible && !paused;
  const desktopIds = desktops.map(device => device.peerId).join('\n');
  const preferred = desktops.find(device => device.reachability.state !== 'offline')?.peerId ?? desktops.at(0)?.peerId ?? '';
  const offline = desktops.find(device => device.peerId === peerId)?.reachability.state === 'offline';
  useEffect(() => {
    const listener = AppState.addEventListener('change', state => {
      setForeground(state === 'active');
    });
    return () => {
      listener.remove();
    };
  }, []);
  useEffect(() => {
    if (!desktopIds.split('\n').includes(peerId) || !peerId) setPeerId(preferred);
  }, [desktopIds, peerId, preferred]);
  useEffect(() => {
    setEntries([]);
    setLoaded(false);
    setError(false);
    retry.current = { failures: 0, next: 0 };
  }, [peerId]);
  const refresh = useCallback(async () => {
    if (!peerId || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    const timeoutState = { expired: false };
    const timeout = setTimeout(() => {
      timeoutState.expired = true;
      controller.abort();
    }, 15_000);
    try {
      const result = await loadRemoteWorkspaceDirectory(peerId, controller.signal);
      if (!controller.signal.aborted) {
        setEntries(result);
        setLoaded(true);
        setError(false);
        retry.current = { failures: 0, next: Date.now() + 15_000 };
      }
    } catch {
      if (!controller.signal.aborted || timeoutState.expired) {
        setError(true);
        retry.current.failures += 1;
        retry.current.next = Date.now() + Math.min(120_000, 15_000 * 2 ** retry.current.failures);
      }
    } finally {
      clearTimeout(timeout);
      if (request.current === controller) {
        request.current = undefined;
        setLoading(false);
      }
    }
  }, [peerId]);
  useEffect(() => {
    if (!active || !peerId || offline) return;
    void refresh();
    const timer = setInterval(() => {
      if (Date.now() >= retry.current.next) void refresh();
    }, 5_000);
    return () => {
      clearInterval(timer);
      request.current?.abort();
      request.current = undefined;
      setLoading(false);
    };
  }, [active, offline, peerId, refresh]);
  return { peerId, setPeerId, entries, loaded, loading, error, refresh, active, visible, offline };
}
