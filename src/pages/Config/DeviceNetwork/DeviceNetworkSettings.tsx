import { CameraView } from 'expo-camera';
import * as Clipboard from 'expo-clipboard';
import type { Device, PairingSession } from 'memeloop';
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Linking, StyleSheet, View } from 'react-native';
import { ActivityIndicator, Button, Divider, Switch, Text, TextInput, useTheme } from 'react-native-paper';
import QRCode from 'react-native-qrcode-svg';
import { AttachmentCacheSettings } from './AttachmentCacheSettings';
import { ConversationDefaultSettings } from './ConversationDefaultSettings';
import { DeviceSettingsTransfer } from './DeviceSettingsTransfer';

import { useQRCodeScanner } from '../../../hooks/useQRCodeScanner';
import { deviceNetworkService } from '../../../services/DeviceNetworkService';
import { applyAndSaveCloudConfig, clearCloudConfig, loadCloudConfig } from '../../../services/DeviceNetworkService/cloudConfig';
import { parseMobileDirectPairingAddress } from '../../../services/DeviceNetworkService/pairingNetworkPolicy';
import { useDeviceNetwork } from '../../../services/DeviceNetworkService/useDeviceNetwork';
import { useConfigFocus } from '../focus';

export function deviceNetworkErrorKey(error: unknown): string {
  const code = error instanceof Error ? error.message : String(error);
  if (/expired|expiry/u.test(code)) return 'DeviceNetwork.ErrorExpired';
  if (code === 'pairing_invite_requires_websocket') return 'DeviceNetwork.ErrorTransport';
  if (code === 'pairing_invite_unreachable') return 'DeviceNetwork.InviteUnavailable';
  if (/invalid|signature|mismatch|malformed/u.test(code)) return 'DeviceNetwork.ErrorInvite';
  if (/trust|unauthoriz|forbidden/u.test(code)) return 'DeviceNetwork.ErrorAuthorization';
  return 'DeviceNetwork.ErrorConnection';
}

/** Mount inside the settings screen's scroll container and ConfigFocusContext. */
export function DeviceNetworkSettings() {
  const { t } = useTranslation();
  const theme = useTheme();
  const network = useDeviceNetwork();
  const focus = useConfigFocus();
  const [mode, setMode] = useState<'connect' | 'paste'>('connect');
  const [advanced, setAdvanced] = useState(focus.field === 'cloud-url' || focus.field === 'access-token');
  const [cloudUrl, setCloudUrl] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [invite, setInvite] = useState('');
  const [address, setAddress] = useState('');
  const [generatedInvite, setGeneratedInvite] = useState('');
  const [busy, setBusy] = useState<string>();
  const [errorKey, setErrorKey] = useState<string>();
  const [notice, setNotice] = useState<string | { confirmedPeerId: string }>();
  const [sharing, setSharing] = useState<Record<string, boolean>>({});
  const [pairingConsent, setPairingConsent] = useState<Record<string, boolean>>({});
  const actionInFlight = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    void loadCloudConfig().then(config => {
      if (!mounted.current || !config) return;
      setCloudUrl(config.cloudUrl);
      setAccessToken(config.accessToken);
    }).catch(() => {
      if (mounted.current) setErrorKey('DeviceNetwork.ErrorSettings');
    });
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (focus.field === 'cloud-url' || focus.field === 'access-token') setAdvanced(true);
  }, [focus.field]);

  async function runAction(key: string, action: () => Promise<void>): Promise<void> {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    setBusy(key);
    setErrorKey(undefined);
    setNotice(undefined);
    try {
      await action();
      if (mounted.current && key === 'sendSettings') setNotice('DeviceNetwork.SettingsSent');
      if (mounted.current && key === 'applySettings') setNotice('DeviceNetwork.SettingsApplied');
    } catch (error) {
      if (mounted.current) setErrorKey(deviceNetworkErrorKey(error));
    } finally {
      actionInFlight.current = false;
      if (mounted.current) setBusy(undefined);
    }
  }
  const disabled = busy !== undefined || !network.started || network.initializing;
  async function connectAddress(value: string) {
    const target = parseMobileDirectPairingAddress(value);
    await network.connectDeviceAddress(target.peerId, { multiaddrs: target.multiaddrs });
  }
  const scanner = useQRCodeScanner({
    onRawScan: data => {
      setInvite(data);
      void runAction('pair', async () => {
        await network.requestPairingInvite(data.trim());
      });
    },
  });
  const sessions = network.pairingSessions.filter(session => session.status === 'pending');
  const trustedDevices = network.devices.filter(device => device.trusted === true);
  // Local consent creates a trust record before the other device confirms.
  useEffect(() => {
    if (typeof notice !== 'object') return;
    return deviceNetworkService.observeSync(result => {
      if (result.peerId === notice.confirmedPeerId) setNotice('DeviceNetwork.Paired');
    });
  }, [notice]);
  const pendingPeers = new Set(sessions.map(session => session.remotePeerId));
  const pairedIds = JSON.stringify(trustedDevices.filter(device => device.trustMode === 'local-pairing').map(device => device.peerId).sort());
  useEffect(() => {
    let current = true;
    const peers = JSON.parse(pairedIds) as string[];
    void Promise.all(peers.map(async peerId => [peerId, await deviceNetworkService.isModelSharingEnabled(peerId)] as const)).then(entries => {
      if (current) setSharing(Object.fromEntries(entries));
    }).catch(() => {
      if (current) setErrorKey('DeviceNetwork.ErrorSettings');
    });
    return () => {
      current = false;
    };
  }, [pairedIds, busy]);

  function shareSwitch(id: string, value: boolean | undefined, onChange: (enabled: boolean) => void) {
    return (
      <View style={styles.deviceHeader}>
        <View style={styles.deviceName}>
          <Text variant='bodyMedium'>{t('DeviceNetwork.ShareModels')}</Text>
          <Text variant='bodySmall' style={{ color: theme.colors.onSurfaceVariant }}>{t('DeviceNetwork.ShareModelsHint')}</Text>
        </View>
        <Switch
          testID={`share-models-${id}`}
          accessibilityLabel={t('DeviceNetwork.ShareModels')}
          disabled={disabled || value === undefined}
          value={value ?? false}
          onValueChange={onChange}
        />
      </View>
    );
  }

  function renderSession(session: PairingSession) {
    return (
      <View key={session.sessionId} testID={`device-network-session-${session.sessionId}`} style={styles.row}>
        <Text variant='titleMedium'>{session.remoteDeviceName}</Text>
        <Text>{t(`DeviceNetwork.Direction.${session.direction}`)}</Text>
        <Text selectable variant='headlineMedium' style={styles.code}>{session.confirmCode.replace(/^(\d{3})(\d{3})$/u, '$1 $2')}</Text>
        <Text>{t('DeviceNetwork.CompareCodes')}</Text>
        {shareSwitch(session.sessionId, pairingConsent[session.sessionId] ?? false, enabled => {
          setPairingConsent(current => ({ ...current, [session.sessionId]: enabled }));
        })}
        <View style={styles.actions}>
          <Button
            mode='contained'
            disabled={disabled}
            onPress={() => {
              void runAction('accept', async () => {
                await network.acceptPairing(session.sessionId);
                if (pairingConsent[session.sessionId]) await deviceNetworkService.setModelSharing(session.remotePeerId, true);
                if (mounted.current) setNotice({ confirmedPeerId: session.remotePeerId });
              });
            }}
          >
            {t('DeviceNetwork.ConfirmMatchingCode')}
          </Button>
          <Button
            mode='outlined'
            disabled={disabled}
            onPress={() => {
              void runAction('reject', () => network.rejectPairing(session.sessionId));
            }}
          >
            {t('DeviceNetwork.RejectPairing')}
          </Button>
        </View>
      </View>
    );
  }

  function renderDevice(device: Device, details = false) {
    const canPair = device.trustMode === 'local-pairing' && !device.trusted && device.reachability.state !== 'offline' && !pendingPeers.has(device.peerId);
    return (
      <View key={device.peerId} style={styles.row}>
        <View style={styles.deviceHeader}>
          <View style={styles.deviceName}>
            <Text variant='titleMedium'>{device.displayName}</Text>
            {device.introducedBy && <Text variant='bodySmall'>{t('DeviceNetwork.IntroducedBy', { deviceName: device.introducedBy.displayName })}</Text>}
            <Text variant='bodySmall'>{t(`DeviceNetwork.Reachability.${device.reachability.state}`)}</Text>
          </View>
          {device.trusted && (
            <Button
              mode='outlined'
              disabled={disabled}
              onPress={() => {
                void runAction('sync', async () => {
                  const result = await network.syncWithDevice(device.peerId);
                  if (mounted.current) setNotice(result.complete ? 'DeviceNetwork.SyncComplete' : 'DeviceNetwork.SyncPartial');
                });
              }}
            >
              {t('DeviceNetwork.Sync')}
            </Button>
          )}
          {device.trusted && device.trustMode === 'local-pairing' && (
            <DeviceSettingsTransfer
              device={device}
              disabled={disabled}
              sharing={sharing[device.peerId]}
              run={runAction}
            />
          )}
        </View>
        {!details && device.trusted && device.trustMode === 'local-pairing' && shareSwitch(device.peerId, sharing[device.peerId], enabled => {
          void runAction('model-sharing', () => deviceNetworkService.setModelSharing(device.peerId, enabled));
        })}
        {details && <Text selectable>{device.peerId}</Text>}
        {(details || canPair) && (
          <View style={styles.actions}>
            {canPair && (
              <Button
                disabled={disabled}
                onPress={() => {
                  void runAction('pair', async () => {
                    const session = await network.requestLocalPairing(device.peerId, { multiaddrs: device.multiaddrs });
                    if (mounted.current && session.status === 'accepted') setNotice('DeviceNetwork.Paired');
                  });
                }}
              >
                {t('DeviceNetwork.Pair')}
              </Button>
            )}
            {details && device.trusted && device.trustMode === 'local-pairing' && (
              <Button
                disabled={disabled}
                onPress={() => {
                  Alert.alert(t('DeviceNetwork.RemoveTrustedDevice'), t('DeviceNetwork.RemoveTrustedDeviceConfirm', { deviceName: device.displayName }), [
                    { text: t('Common.Cancel'), style: 'cancel' },
                    {
                      text: t('DeviceNetwork.RemoveTrustedDevice'),
                      style: 'destructive',
                      onPress: () => {
                        void runAction('remove', () => network.removeTrustedDevice(device.peerId));
                      },
                    },
                  ]);
                }}
              >
                {t('DeviceNetwork.RemoveTrustedDevice')}
              </Button>
            )}
          </View>
        )}
      </View>
    );
  }

  return (
    <View testID='device-network-panel' style={styles.panel}>
      <ConversationDefaultSettings />
      <Divider />
      <AttachmentCacheSettings />
      <Divider />
      {network.initializing && !network.started && (
        <View style={styles.actions}>
          <ActivityIndicator size='small' />
          <Text accessibilityLiveRegion='polite'>{t('DeviceNetwork.Starting')}</Text>
        </View>
      )}
      {network.error && (
        <>
          <Text accessibilityRole='alert' style={{ color: theme.colors.error }}>
            {t(network.error.message === 'invalid_device_identity' ? 'DeviceNetwork.ErrorIdentity' : 'DeviceNetwork.StartFailed')}
          </Text>
          <Button
            testID='device-network-refresh'
            disabled={busy !== undefined || network.initializing}
            onPress={() => {
              void runAction('refresh', () => network.refresh());
            }}
          >
            {t('DeviceNetwork.RetryStart')}
          </Button>
        </>
      )}
      {!network.error && errorKey && <Text accessibilityRole='alert' style={{ color: theme.colors.error }}>{t(errorKey)}</Text>}
      {notice && <Text accessibilityLiveRegion='polite'>{t(typeof notice === 'string' ? notice : 'DeviceNetwork.AcceptedLocally')}</Text>}
      {busy && <Text accessibilityLiveRegion='polite'>{t('DeviceNetwork.Working')}</Text>}
      {sessions.length > 0 && (
        <View testID='device-network-pairing-requests' style={styles.panel}>
          <Text variant='titleMedium'>{t('DeviceNetwork.PairingRequests')}</Text>
          {sessions.map(renderSession)}
        </View>
      )}
      {trustedDevices.length > 0 && (
        <View testID='device-network-trusted-devices' style={styles.panel}>
          {trustedDevices.map(device => renderDevice(device))}
        </View>
      )}
      <View testID='device-network-nearby-devices' style={styles.panel}>
        <Text variant='titleMedium'>{t('DeviceNetwork.NearbyDevices')}</Text>
        <Text>{t('DeviceNetwork.Discovery.' + (network.discoveryStatus ?? 'stopped'))}</Text>
        {network.devices.filter(device => !device.trusted && device.trustMode === 'local-pairing' && device.reachability.state !== 'offline').map(device => renderDevice(device))}
        {network.discoveryStatus === 'denied' && (
          <Button
            onPress={() => {
              void Linking.openSettings();
            }}
          >
            {t('DeviceNetwork.OpenAppSettings')}
          </Button>
        )}
        {(network.discoveryStatus === 'error' || network.discoveryStatus === 'connection-error' || network.discoveryStatus === 'scanning') && (
          <Button
            testID='device-network-rescan'
            disabled={disabled}
            onPress={() => {
              deviceNetworkService.lanDiscovery.retry();
            }}
          >
            {t('DeviceNetwork.Rescan')}
          </Button>
        )}
      </View>
      {mode === 'connect'
        ? (
          <>
            {trustedDevices.length === 0 && sessions.length === 0 && <Text>{t('DeviceNetwork.EmptyDevicesHelp')}</Text>}
            {scanner.qrScannerOpen && <CameraView style={styles.camera} barcodeScannerSettings={{ barcodeTypes: ['qr'] }} onBarcodeScanned={scanner.handleBarcodeScanned} />}
            <Button testID='device-network-scan-invite' mode='contained' icon='qrcode-scan' disabled={disabled} onPress={scanner.toggleScanner}>
              {t(scanner.qrScannerOpen ? 'DeviceNetwork.CloseScanner' : 'DeviceNetwork.ScanInvite')}
            </Button>
            {scanner.hasPermission === false && (
              <>
                <Text accessibilityRole='alert'>{t('DeviceNetwork.CameraPermission')}</Text>
                <Button
                  onPress={() => {
                    void runAction('settings', () => Linking.openSettings());
                  }}
                >
                  {t('DeviceNetwork.OpenAppSettings')}
                </Button>
              </>
            )}
            <Button
              testID='device-network-paste-invite'
              mode='text'
              disabled={disabled}
              onPress={() => {
                scanner.setQrScannerOpen(false);
                setMode('paste');
              }}
            >
              {t('DeviceNetwork.PasteInvite')}
            </Button>
          </>
        )
        : (
          <>
            <TextInput
              testID='device-network-pairing-invite-input'
              mode='outlined'
              multiline
              autoCapitalize='none'
              autoCorrect={false}
              label={t('DeviceNetwork.PairingInvite')}
              value={invite}
              onChangeText={setInvite}
            />
            <Button
              testID='device-network-pair-invite'
              mode='contained'
              disabled={disabled || invite.trim() === ''}
              onPress={() => {
                void runAction('pair', async () => {
                  const value = invite.trim();
                  if (value.startsWith('/')) await connectAddress(value);
                  else await network.requestPairingInvite(value);
                  if (mounted.current) {
                    setInvite('');
                    setMode('connect');
                  }
                });
              }}
            >
              {t('DeviceNetwork.PairInvite')}
            </Button>
            <Button
              testID='device-network-pairing-back'
              icon='arrow-left'
              disabled={busy !== undefined}
              onPress={() => {
                setMode('connect');
              }}
            >
              {t('DeviceNetwork.BackToConnect')}
            </Button>
          </>
        )}
      {network.pairingInviteAvailable && (
        <Button
          testID='device-network-generate-pairing-invite'
          mode='outlined'
          icon='qrcode'
          disabled={disabled}
          onPress={() => {
            void runAction('invite', async () => {
              const value = await network.createPairingInvite();
              if (mounted.current) setGeneratedInvite(value);
            });
          }}
        >
          {t('DeviceNetwork.GeneratePairingInvite')}
        </Button>
      )}
      {generatedInvite !== '' && network.pairingInviteAvailable && (
        <View style={styles.qr}>
          <QRCode value={generatedInvite} size={220} backgroundColor='white' color='black' />
          <Text>{t('DeviceNetwork.PairingInviteQrDescription')}</Text>
          <Button
            onPress={() => {
              void runAction('copy', async () => {
                await Clipboard.setStringAsync(generatedInvite);
                if (mounted.current) setNotice('DeviceNetwork.InviteCopied');
              });
            }}
          >
            {t('DeviceNetwork.CopyInvite')}
          </Button>
        </View>
      )}
      <Divider />
      <Button
        testID='device-network-advanced-toggle'
        accessibilityState={{ expanded: advanced }}
        icon={advanced ? 'chevron-up' : 'chevron-down'}
        onPress={() => {
          setAdvanced(value => !value);
        }}
      >
        {t('DeviceNetwork.Advanced')}
      </Button>
      {advanced && (
        <View testID='device-network-advanced' style={styles.panel}>
          <Text variant='titleMedium'>{t('DeviceNetwork.LocalDevice')}</Text>
          {network.localDevice && <Text testID='device-network-local-device' selectable>{network.localDevice.displayName} · {network.localDevice.peerId}</Text>}
          {network.started && (
            <Text testID='device-network-discovery-status'>
              {network.pairingInviteAvailable ? t('DeviceNetwork.InboundAvailable') : <Text testID='device-network-invite-unavailable'>{t('DeviceNetwork.OutboundReady')}</Text>}
            </Text>
          )}
          {!network.error && (
            <Button
              testID='device-network-refresh'
              disabled={busy !== undefined || network.initializing}
              onPress={() => {
                void runAction('refresh', () => network.refresh());
              }}
            >
              {t('DeviceNetwork.Refresh')}
            </Button>
          )}
          <Text variant='titleMedium'>{t('DeviceNetwork.DirectConnect')}</Text>
          <Text>{t('DeviceNetwork.DirectInstructions')}</Text>
          <TextInput
            testID='device-network-direct-address'
            mode='outlined'
            multiline
            autoCapitalize='none'
            autoCorrect={false}
            label={t('DeviceNetwork.DirectAddress')}
            value={address}
            onChangeText={setAddress}
          />
          <Button
            testID='device-network-direct-connect'
            mode='outlined'
            disabled={disabled || address.trim() === ''}
            onPress={() => {
              void runAction('pair', async () => {
                await connectAddress(address);
                if (mounted.current) setAdvanced(false);
              });
            }}
          >
            {t('DeviceNetwork.DirectConnect')}
          </Button>
          {network.devices.length > 0 && network.devices.map(device => renderDevice(device, true))}
          <Divider />
          <Text variant='titleMedium'>{t('DeviceNetwork.CloudConfiguration')}</Text>
          <Text>{t('DeviceNetwork.CloudOptional')}</Text>
          <Text testID='device-network-cloud-status'>{t(`DeviceNetwork.CloudState.${network.cloudStatus.status}`)}</Text>
          {network.cloudStatus.lastError && <Text style={{ color: theme.colors.error }}>{t('DeviceNetwork.ErrorCloud')}</Text>}
          <TextInput
            mode='outlined'
            autoFocus={focus.field === 'cloud-url'}
            autoCapitalize='none'
            autoCorrect={false}
            label={t('DeviceNetwork.CloudUrl')}
            value={cloudUrl}
            onChangeText={setCloudUrl}
          />
          <TextInput
            mode='outlined'
            autoFocus={focus.field === 'access-token'}
            autoCapitalize='none'
            autoCorrect={false}
            secureTextEntry
            label={t('DeviceNetwork.AccessToken')}
            value={accessToken}
            onChangeText={setAccessToken}
          />
          <View style={styles.actions}>
            <Button
              disabled={disabled || !cloudUrl.trim() || !accessToken.trim()}
              onPress={() => {
                void runAction('cloud', async () => {
                  await applyAndSaveCloudConfig({ cloudUrl, accessToken }, config => deviceNetworkService.applyVerifiedCloudConfig(config));
                  await network.refresh();
                });
              }}
            >
              {t('Common.Save')}
            </Button>
            <Button
              disabled={disabled || network.cloudStatus.status === 'not-configured'}
              onPress={() => {
                void runAction('clear-cloud', async () => {
                  await clearCloudConfig();
                  await deviceNetworkService.applyCloudConfig(undefined);
                  if (mounted.current) {
                    setAccessToken('');
                    setGeneratedInvite('');
                  }
                  await network.refresh();
                });
              }}
            >
              {t('DeviceNetwork.ClearCloudConfiguration')}
            </Button>
            <Button
              disabled={disabled || network.cloudStatus.status === 'not-configured'}
              onPress={() => {
                void runAction('directory', () => network.syncCloudDevices());
              }}
            >
              {t('DeviceNetwork.SyncCloudDevices')}
            </Button>
          </View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { gap: 12, paddingBottom: 16 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  row: { gap: 8, paddingVertical: 8 },
  deviceHeader: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  deviceName: { flex: 1, gap: 4 },
  code: { fontFamily: 'monospace' },
  camera: { height: 260, width: '100%' },
  qr: { alignItems: 'center', gap: 12, padding: 12 },
});
