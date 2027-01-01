import { useFocusEffect } from '@react-navigation/native';
import { type ReactNode, useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BackHandler, Keyboard, PanResponder, StyleSheet, View } from 'react-native';
import { IconButton, Menu, Text, useTheme } from 'react-native-paper';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useConfigStore } from '../../store/config';
import { LocalWikiView } from './LocalWikiView';
import { RemoteWikiView } from './RemoteWikiView';

// Object identity distinguishes successive clicks on the same title.
export type WikiNavigation = { title: string };
export type OpenWiki = { peerId: string; workspaceId: string; name?: string; navigation?: WikiNavigation };
export type ResourceMode = 'open' | 'wiki' | 'folder';

export function ResourceMenu({ onSelect, disabled, label, pick }: {
  onSelect: (mode: ResourceMode) => void;
  disabled: boolean;
  label: string;
  pick: () => void;
}) {
  const { t } = useTranslation();
  const [visible, setVisible] = useState(false);
  const close = () => {
    setVisible(false);
  };
  const select = (mode: ResourceMode) => {
    close();
    Keyboard.dismiss();
    onSelect(mode);
  };
  return (
    <Menu
      visible={visible}
      onDismiss={close}
      anchor={
        <IconButton
          icon='plus'
          accessibilityLabel={t('AgentWiki.More')}
          onPress={() => {
            setVisible(true);
          }}
        />
      }
    >
      <Menu.Item
        leadingIcon='book-open-page-variant'
        title={t('AgentWiki.Open')}
        onPress={() => {
          select('open');
        }}
      />
      <Menu.Item
        leadingIcon='book-plus-outline'
        title={t('AgentWiki.Attach')}
        onPress={() => {
          select('wiki');
        }}
      />
      <Menu.Item
        leadingIcon='folder-plus-outline'
        title={t('AgentWiki.Folder')}
        onPress={() => {
          select('folder');
        }}
      />
      <Menu.Item
        leadingIcon='paperclip'
        title={label}
        disabled={disabled}
        onPress={() => {
          close();
          pick();
        }}
      />
    </Menu>
  );
}

const styles = StyleSheet.create({
  row: { flex: 1, flexDirection: 'row' },
  fill: { flex: 1 },
  hidden: { ...StyleSheet.absoluteFillObject, opacity: 0 },
  header: { flexDirection: 'row', alignItems: 'center' },
  divider: { width: 18, alignItems: 'center', justifyContent: 'center' },
  grip: { width: 4, height: 56, borderRadius: 2 },
});

export function ConversationWikiLayout({ children, wiki, localPeerId, previewWikiId, close, choose }: {
  children: ReactNode;
  wiki?: OpenWiki;
  localPeerId: string;
  previewWikiId?: string;
  close: () => void;
  choose: () => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [width, setWidth] = useState(0);
  const [ratio, setRatio] = useState(() => useConfigStore.getState().agentSplitRatio ?? 0.5);
  const current = useRef(ratio);
  const available = width - styles.divider.width;
  const split = !!wiki && available >= 640;
  const covered = !!wiki && !split;
  const localViewId = wiki?.peerId === localPeerId ? wiki.workspaceId : previewWikiId;
  const minRatio = split ? 320 / available : 0;
  const clamp = useCallback((value: number) => Math.min(1 - minRatio, Math.max(minRatio, value)), [minRatio]);
  const drag = useMemo(() => {
    let start = 0;
    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onPanResponderGrant: () => {
        start = clamp(current.current);
      },
      onPanResponderMove: (_, gesture) => {
        setRatio(clamp(start + gesture.dx / available));
      },
      onPanResponderTerminate: () => {
        setRatio(current.current);
      },
      onPanResponderRelease: (_, gesture) => {
        current.current = clamp(start + gesture.dx / available);
        setRatio(current.current);
        useConfigStore.getState().set({ agentSplitRatio: current.current });
      },
    });
  }, [available, clamp]);

  useFocusEffect(useCallback(() => {
    if (!wiki) return;
    const listener = BackHandler.addEventListener('hardwareBackPress', () => {
      close();
      return true;
    });
    return () => {
      listener.remove();
    };
  }, [wiki, close]));

  return (
    <View
      style={styles.row}
      onLayout={event => {
        setWidth(event.nativeEvent.layout.width);
      }}
    >
      {/* A zero-size inverted list loses its scroll position when the wiki closes. */}
      <View
        style={covered ? styles.hidden : split ? { width: available * clamp(ratio) } : styles.fill}
        pointerEvents={covered ? 'none' : 'auto'}
        accessibilityElementsHidden={covered}
        importantForAccessibility={covered ? 'no-hide-descendants' : 'auto'}
      >
        {children}
      </View>
      {split && (
        <View {...drag.panHandlers} style={styles.divider} accessibilityLabel={t('AgentWiki.Resize')} hitSlop={6}>
          <View style={[styles.grip, { backgroundColor: colors.outline }]} />
        </View>
      )}
      <View style={wiki ? [styles.fill, { paddingBottom: insets.bottom }] : undefined}>
        {wiki && (
          <View style={styles.header}>
            <IconButton icon={split ? 'close' : 'arrow-left'} accessibilityLabel={t('AgentWiki.Back')} onPress={close} />
            <Text numberOfLines={1} style={styles.fill}>
              {wiki.name || (wiki.workspaceId === 'default' ? t('AgentWiki.Default') : wiki.workspaceId)}
            </Text>
            <IconButton icon='bookshelf' accessibilityLabel={t('AgentWiki.Open')} onPress={choose} />
          </View>
        )}
        {localViewId && (
          <LocalWikiView
            workspaceId={localViewId}
            visible={wiki?.peerId === localPeerId}
            navigation={wiki?.peerId === localPeerId ? wiki.navigation : undefined}
          />
        )}
        {wiki && wiki.peerId !== localPeerId &&
          <RemoteWikiView key={`${wiki.peerId}:${wiki.workspaceId}`} peerId={wiki.peerId} workspaceId={wiki.workspaceId} navigation={wiki.navigation} />}
      </View>
    </View>
  );
}
