import {
  addModelShortcuts,
  type Device,
  initialSelection,
  modelSettingsOffer,
  selectedSettings,
  type SettingsOffer,
  settingsOfferMethod,
  sharedWorkflowId,
  workflowSettingsOffer,
} from 'memeloop/mobile';
import React, { useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { KeyboardAvoidingView, StyleSheet } from 'react-native';
import { Button, Dialog, IconButton, Menu, Portal, Text } from 'react-native-paper';
import { deviceNetworkService as network } from '../../../services/DeviceNetworkService';
import { loadAISettings, setDefaultAIModel } from '../../../services/ExternalAPIService/config';
import { useConfigStore } from '../../../store/config';
import { TransferChoices } from './TransferChoices';

const styles = StyleSheet.create({
  viewport: { flex: 1 },
  dialog: { marginVertical: 12, maxHeight: '94%' },
  catalog: { height: '92%' },
  title: { fontSize: 18, lineHeight: 24, marginTop: 16, marginBottom: 8 },
});

async function sendPreview(kind: SettingsOffer['kind']) {
  const config = useConfigStore.getState();
  if (kind === 'workflow') return workflowSettingsOffer(config.workflowSettings[sharedWorkflowId]);
  const [settings, identity] = await Promise.all([loadAISettings(), network.getLocalIdentity()]);
  const catalog = settings.providers.filter(provider => provider.models.length).map(provider => ({
    providerId: provider.id,
    name: provider.name,
    models: provider.models.map(({ id, name }) => ({ modelId: id, name })),
  }));
  return modelSettingsOffer({ default: settings.defaultModel, free: config.smallModel }, identity.peerId, catalog);
}

async function applyOffer(offer: SettingsOffer, peerId: string) {
  const config = useConfigStore.getState();
  if (offer.kind === 'models') {
    const model = offer.choices.default;
    if (model) await setDefaultAIModel(model.providerId, model.modelId, model.ownerPeerId, model.parameters);
    if (offer.choices.free || offer.catalog) {
      config.set({
        ...(offer.choices.free && { smallModel: offer.choices.free }),
        ...(offer.catalog && { sharedModelShortcuts: addModelShortcuts(config.sharedModelShortcuts, peerId, offer.catalog) }),
      });
    }
  } else {
    const settings = config.workflowSettings;
    config.set({ workflowSettings: { ...settings, [sharedWorkflowId]: { ...settings[sharedWorkflowId], ...offer.choices } } });
  }
}

interface Props {
  device: Device;
  disabled: boolean;
  sharing: boolean;
  run: (key: string, action: () => Promise<void>) => Promise<void>;
}

export function DeviceSettingsTransfer({ device, disabled, sharing, run }: Props) {
  const { t } = useTranslation();
  const { peerId } = device;
  const inbox = network.settingsInbox;
  const pending = useSyncExternalStore(inbox.subscribe, inbox.snapshot).find(item => item.peerId === peerId)?.offer;
  const [menu, setMenu] = useState(false);
  const [preview, setPreview] = useState<{ offer: SettingsOffer; receiving: boolean; current?: SettingsOffer }>();
  const [selection, setSelection] = useState<ReturnType<typeof initialSelection>>();
  const open = async (offer: SettingsOffer, receiving: boolean) => {
    setMenu(false);
    const current: SettingsOffer | undefined = !receiving ? undefined : offer.kind === 'models'
      ? { kind: 'models', choices: { default: (await loadAISettings()).defaultModel, free: useConfigStore.getState().smallModel } }
      : await sendPreview('workflow');
    setSelection(initialSelection(offer));
    setPreview({ offer, receiving, current });
  };
  const close = () => {
    setPreview(undefined);
  };
  const submit = async () => {
    if (!preview || !selection) return;
    const offer = selectedSettings(preview.offer, selection.selected);
    if (preview.receiving) {
      await applyOffer(offer, peerId);
      inbox.replace(peerId, offer.kind);
    } else await network.sendRpc(peerId, settingsOfferMethod.method, offer);
    close();
  };
  const needsSharing = !preview?.receiving && preview?.offer.kind === 'models' && !sharing;
  return (
    <>
      <Menu
        visible={menu}
        onDismiss={() => {
          setMenu(false);
        }}
        anchor={
          <IconButton
            icon={pending ? 'inbox-arrow-down' : 'chevron-down'}
            accessibilityLabel={t('DeviceNetwork.MoreSync')}
            disabled={disabled}
            onPress={() => {
              setMenu(true);
            }}
          />
        }
      >
        {pending && <Menu.Item title={t('DeviceNetwork.Review')} onPress={() => void run('preview', () => open(pending, true))} />}
        {(['models', 'workflow'] as const).map(kind => (
          <Menu.Item
            key={kind}
            title={t(kind === 'models' ? 'DeviceNetwork.SyncModels' : 'DeviceNetwork.SyncWorkflow')}
            onPress={() => void run('preview', async () => open(await sendPreview(kind), false))}
          />
        ))}
      </Menu>
      {preview && selection && (!preview.receiving || preview.offer === pending) && (
        <Portal>
          <KeyboardAvoidingView behavior='height' style={styles.viewport}>
            <Dialog visible onDismiss={close} style={[styles.dialog, preview.offer.kind === 'models' && !!preview.offer.catalog?.length && styles.catalog]}>
              <Dialog.Title style={styles.title} numberOfLines={1}>
                {t(preview.offer.kind === 'models' ? 'DeviceNetwork.SyncModels' : 'DeviceNetwork.SyncWorkflow')} · {device.displayName}
              </Dialog.Title>
              <TransferChoices {...preview} selection={selection} onChange={setSelection} />
              {needsSharing && (
                <Dialog.Content>
                  <Text>{t('DeviceNetwork.EnableSharing')}</Text>
                </Dialog.Content>
              )}
              <Dialog.Actions>
                {preview.receiving && (
                  <Button
                    onPress={() => {
                      inbox.replace(peerId, preview.offer.kind);
                      close();
                    }}
                  >
                    {t('DeviceNetwork.Dismiss')}
                  </Button>
                )}
                <Button onPress={close}>{t('DeviceNetwork.CancelTransfer')}</Button>
                <Button disabled={disabled || !selection.selected.size || needsSharing} onPress={() => void run(preview.receiving ? 'applySettings' : 'sendSettings', submit)}>
                  {t(preview.receiving ? 'DeviceNetwork.ApplySettings' : 'DeviceNetwork.SendSettings')}
                </Button>
              </Dialog.Actions>
            </Dialog>
          </KeyboardAvoidingView>
        </Portal>
      )}
    </>
  );
}
