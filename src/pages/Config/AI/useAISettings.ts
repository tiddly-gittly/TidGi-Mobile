import type { ModelCatalog } from 'memeloop/model-catalog';
import { useEffect, useState } from 'react';
import { AISettings, loadAISettings, subscribeAISettings } from '../../../services/ExternalAPIService/config';
import { loadCachedModelCatalog, refreshModelCatalog } from '../../../services/ModelCatalogService';

export function useAISettings() {
  const [settings, setSettings] = useState<AISettings>({ version: 2, providers: [] });
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [catalog, setCatalog] = useState<ModelCatalog>();
  useEffect(() => {
    let active = true;
    const load = () => {
      void loadAISettings().then(value => {
        if (active) {
          setSettings(value);
          setReady(true);
        }
      }).catch(() => {
        if (active) setError('ExternalAPI.ErrorStorage');
      });
    };
    load();
    const unsubscribe = subscribeAISettings(load);
    const controller = new AbortController();
    void loadCachedModelCatalog().then(value => {
      if (active) setCatalog(value);
    }).catch(() => undefined);
    void refreshModelCatalog(controller.signal).then(value => {
      if (active) setCatalog(value);
    }).catch(() => undefined);
    return () => {
      active = false;
      unsubscribe();
      controller.abort();
    };
  }, []);
  const run = async (action: () => Promise<AISettings>): Promise<AISettings | undefined> => {
    setBusy(true);
    setError('');
    try {
      const value = await action();
      setSettings(value);
      return value;
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : '';
      setError(
        ({
          external_api_config_incomplete: 'ExternalAPI.ErrorIncomplete',
          external_api_config_too_large: 'ExternalAPI.ErrorTooLarge',
          external_api_invalid_api_mode: 'ExternalAPI.ErrorInvalidAPIMode',
          external_api_invalid_identifier: 'ExternalAPI.ErrorInvalidIdentifier',
          external_api_invalid_model_limit: 'Workflow.InvalidLimit',
          external_api_invalid_url: 'ExternalAPI.ErrorInvalidURL',
        } as Record<string, string>)[message] ?? 'ExternalAPI.ErrorStorage',
      );
      return undefined;
    } finally {
      setBusy(false);
    }
  };
  return { settings, ready, error, busy, catalog, run };
}
