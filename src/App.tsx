import { NavigationContainer } from '@react-navigation/native';
import { createStackNavigator, type StackNavigationProp } from '@react-navigation/stack';
import { Buffer } from 'buffer';
import i18n from 'i18next';
import { ScriptWorkerHost } from './services/AgentLoopService/ScriptWorkerHost';
import { conversationIdFromUrl } from './services/ConversationEntryService/entrySelection';
import './i18n/index';
import Ionicons from '@expo/vector-icons/Ionicons';
import { HeaderBackButton } from '@react-navigation/elements';
import { StatusBar } from 'expo-status-bar';
import React, { useEffect } from 'react';
import { I18nextProvider, useTranslation } from 'react-i18next';
import { useColorScheme } from 'react-native';
import { PaperProvider } from 'react-native-paper';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { styled, ThemeProvider } from 'styled-components/native';
import { useShallow } from 'zustand/react/shallow';
import { darkTheme, lightTheme } from './constants/theme';
import { AgentChat } from './pages/AgentChat';
import { AgentSchedule } from './pages/AgentSchedule';
import { Config } from './pages/Config';
import { ConfigDetail } from './pages/Config/ConfigDetail';
import { configDetailPages, type ConfigDetailParameters } from './pages/Config/detailPages';
import { CreateWorkspace } from './pages/CreateWorkspace/Index';
import { PreviewWebView, type PreviewWebViewProps } from './pages/CreateWorkspace/PreviewWebView';
import { Importer, type ImporterProps } from './pages/Importer/Index';
import { MainMenu, type MainMenuProps } from './pages/MainMenu';
import { WikiWebView, type WikiWebViewProps } from './pages/WikiWebView';
import {
  WebPageDetailPage,
  WorkspaceAddServerPage,
  WorkspaceChangesPage,
  WorkspaceDetailPage,
  WorkspacePerformancePage,
  WorkspaceRoutingConfigPage,
  WorkspaceServerEditPage,
  WorkspaceSettingsPage,
  WorkspaceSubWikiManagerPage,
  WorkspaceSyncPage,
} from './pages/Workspace';

// Polyfill Buffer globally for isomorphic-git and other Node.js modules
if (typeof global.Buffer === 'undefined') {
  global.Buffer = Buffer;
}

const SettingsIcon = styled(Ionicons)`
  margin-right: 10px;
`;
const AppSafeArea = styled(SafeAreaView)`
  flex: 1;
`;
import { restoreConfiguredMobileGoals } from './services/AgentLoopService/configuredRuntime';
import { initializeMobileAnalytics, trackMobileAppLaunch } from './services/AnalyticsService';
import { initializeDeviceNetworkRuntime } from './services/DeviceNetworkService/runtime';
import { initializeMobileLogger } from './services/LoggerService';
import { useRegisterReceivingShareIntent } from './services/NativeService/hooks';
import { useConfigStore } from './store/config';
import { navigationReference } from './utils/RootNavigation';

export type RootStackParameterList = {
  AgentChat: { conversationId?: string; entryKey?: string } | undefined;
  AgentSchedule: { conversationId: string };
  Config: { focusItem?: string } | undefined;
  ConfigDetail: ConfigDetailParameters;
  CreateWorkspace: undefined;
  Importer: ImporterProps;
  MainMenu: MainMenuProps | undefined;
  PreviewWebView: PreviewWebViewProps;
  WebPageDetail: { id: string };
  WorkspaceAddServer: { id: string };
  WorkspaceChanges: { id: string };
  WorkspaceDetail: { id: string };
  WorkspacePerformance: { id: string };
  WorkspaceRoutingConfig: { id: string };
  WorkspaceServerEdit: { id: string; serverId: string };
  WorkspaceSettingsPage: { id: string };
  WorkspaceSubWikiManager: { id: string };
  WorkspaceSync: { id: string };
  WikiWebView: WikiWebViewProps;
};

type RootStackNavigation<RouteName extends keyof RootStackParameterList> = StackNavigationProp<RootStackParameterList, RouteName>;

const Stack = createStackNavigator<RootStackParameterList>();

export const App: React.FC = () => {
  const { t } = useTranslation();
  const themeConfig = useConfigStore(state => state.theme);
  const colorScheme = useColorScheme();
  const theme = (themeConfig === 'default' ? colorScheme : (themeConfig ?? colorScheme)) === 'light' ? lightTheme : darkTheme;
  const [translucentStatusBar, hideStatusBar] = useConfigStore(useShallow(state => [state.translucentStatusBar, state.hideStatusBar]));
  const { importSuccessSnackBar } = useRegisterReceivingShareIntent();

  useEffect(() => {
    initializeMobileLogger();
    const cleanupAnalytics = initializeMobileAnalytics();
    void trackMobileAppLaunch();
    let cleanupDeviceNetwork: (() => void) | undefined;
    let disposed = false;
    void initializeDeviceNetworkRuntime()
      .then((cleanup) => {
        if (disposed) cleanup();
        else cleanupDeviceNetwork = cleanup;
      })
      .catch((error: unknown) => {
        console.warn('[DeviceNetwork] failed to initialize', error);
      });
    void restoreConfiguredMobileGoals().catch((error: unknown) => {
      console.warn('[MobileAgentLoop] failed to restore local goals', error);
    });

    return () => {
      disposed = true;
      cleanupDeviceNetwork?.();
      cleanupAnalytics();
    };
  }, []);

  return (
    <I18nextProvider i18n={i18n}>
      <PaperProvider theme={theme}>
        <ThemeProvider theme={theme}>
          <SafeAreaProvider>
            <AppSafeArea edges={['bottom']}>
              <StatusBar translucent={translucentStatusBar} hidden={hideStatusBar} />
              <ScriptWorkerHost />
              <NavigationContainer
                ref={navigationReference}
                theme={theme.reactNavigation}
                linking={{
                  prefixes: ['tidgi://'],
                  config: { screens: { AgentChat: 'agent' } },
                  getStateFromPath: path => {
                    const conversationId = conversationIdFromUrl(`tidgi://${path.replace(/^\//, '')}`);
                    return conversationId ? { routes: [{ name: 'AgentChat', params: { conversationId, entryKey: String(Date.now()) } }] } : undefined;
                  },
                }}
              >
                <Stack.Navigator initialRouteName='MainMenu'>
                  <Stack.Screen name='WikiWebView' component={WikiWebView} options={{ headerShown: false }} />
                  <Stack.Screen
                    name='Config'
                    component={Config}
                    options={({ navigation }: { navigation: RootStackNavigation<'Config'> }) => ({
                      headerTitle: t('Preference.Title'),
                      headerTitleStyle: { color: theme.colors.primary },
                      headerLeft: () => (
                        <HeaderBackButton
                          label={t('Menu.Back')}
                          onPress={() => {
                            if (navigation.canGoBack()) {
                              navigation.goBack();
                              return;
                            }
                            navigation.navigate('MainMenu');
                          }}
                        />
                      ),
                    })}
                  />
                  <Stack.Screen
                    name='ConfigDetail'
                    component={ConfigDetail}
                    options={({ route }) => ({ title: t(configDetailPages[route.params.page].titleKey) })}
                  />
                  <Stack.Screen
                    name='MainMenu'
                    component={MainMenu}
                    options={({ navigation }: { navigation: RootStackNavigation<'MainMenu'> }) => ({
                      headerTitle: t('Sidebar.Main'),
                      headerTitleStyle: { color: theme.colors.primary },
                      headerRight: () => (
                        <SettingsIcon
                          testID='settings-icon-button'
                          name='settings'
                          size={32}
                          color={theme.colors.primary}
                          onPress={() => {
                            navigation.navigate('Config');
                          }}
                        />
                      ),
                    })}
                  />
                  <Stack.Screen
                    name='AgentChat'
                    component={AgentChat}
                    options={() => ({
                      headerTitle: t('AgentChat.Title'),
                      headerTitleStyle: { color: theme.colors.primary },
                    })}
                  />
                  <Stack.Screen
                    name='AgentSchedule'
                    component={AgentSchedule}
                    options={() => ({
                      headerTitle: t('ScheduledTask.Title'),
                      headerTitleStyle: { color: theme.colors.primary },
                    })}
                  />
                  <Stack.Screen
                    name='Importer'
                    options={() => ({
                      headerTitle: t('AddWorkspace.ImportWiki'),
                      headerTitleStyle: { color: theme.colors.primary },
                    })}
                    component={Importer}
                  />
                  <Stack.Screen
                    name='CreateWorkspace'
                    options={() => ({
                      headerTitle: t('AddWorkspace.AddWorkspace'),
                      headerTitleStyle: { color: theme.colors.primary },
                    })}
                    component={CreateWorkspace}
                  />
                  <Stack.Screen
                    name='WorkspaceDetail'
                    component={WorkspaceDetailPage}
                    options={{ headerTitleStyle: { color: theme.colors.primary } }}
                  />
                  <Stack.Screen
                    name='WebPageDetail'
                    component={WebPageDetailPage}
                    options={{ headerTitleStyle: { color: theme.colors.primary } }}
                  />
                  <Stack.Screen
                    name='WorkspaceSync'
                    component={WorkspaceSyncPage}
                    options={{ headerTitleStyle: { color: theme.colors.primary } }}
                  />
                  <Stack.Screen
                    name='WorkspaceChanges'
                    component={WorkspaceChangesPage}
                    options={{ headerTitleStyle: { color: theme.colors.primary } }}
                  />
                  <Stack.Screen
                    name='WorkspaceSettingsPage'
                    component={WorkspaceSettingsPage}
                    options={{ headerTitleStyle: { color: theme.colors.primary } }}
                  />
                  <Stack.Screen
                    name='WorkspaceSubWikiManager'
                    component={WorkspaceSubWikiManagerPage}
                    options={{ headerTitleStyle: { color: theme.colors.primary } }}
                  />
                  <Stack.Screen
                    name='WorkspacePerformance'
                    component={WorkspacePerformancePage}
                    options={{ headerTitleStyle: { color: theme.colors.primary } }}
                  />
                  <Stack.Screen
                    name='WorkspaceRoutingConfig'
                    component={WorkspaceRoutingConfigPage}
                    options={{ headerTitleStyle: { color: theme.colors.primary } }}
                  />
                  <Stack.Screen
                    name='WorkspaceServerEdit'
                    component={WorkspaceServerEditPage}
                    options={{ headerTitleStyle: { color: theme.colors.primary } }}
                  />
                  <Stack.Screen
                    name='WorkspaceAddServer'
                    component={WorkspaceAddServerPage}
                    options={{ headerTitleStyle: { color: theme.colors.primary } }}
                  />
                  <Stack.Screen
                    name='PreviewWebView'
                    options={() => ({
                      headerTitle: t('AddWorkspace.PreviewWebView'),
                      headerTitleStyle: { color: theme.colors.primary },
                    })}
                    component={PreviewWebView}
                  />
                </Stack.Navigator>
                {importSuccessSnackBar}
              </NavigationContainer>
            </AppSafeArea>
          </SafeAreaProvider>
        </ThemeProvider>
      </PaperProvider>
    </I18nextProvider>
  );
};
