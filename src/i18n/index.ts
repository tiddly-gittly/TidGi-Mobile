import { getLocales } from 'expo-localization';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';

import { useConfigStore } from '../store/config';
import en from './localization/locales/en/translation.json';
import ja from './localization/locales/ja/translation.json';
import zh_CN from './localization/locales/zh_CN/translation.json';

export const defaultLanguage = 'zh_CN';
export const supportedLanguages = [
  { label: 'English', value: 'en' },
  { label: '中文（简体）', value: defaultLanguage },
  { label: '日本語', value: 'ja' },
];
export const detectedLanguage = getLocales()[0].languageCode;
void i18n.use(initReactI18next).init({
  fallbackLng: 'en',
  resources: {
    en: {
      translation: en,
    },
    ja: {
      translation: ja,
    },
    zh_CN: {
      translation: zh_CN,
    },
    // getLocales()[0].languageCode returns zh instead of zh_CN
    zh: {
      translation: zh_CN,
    },
  },
  compatibilityJSON: 'v4',
  // getState() only have value when it is in dev mode hot reload, will return default value on production, use `subscribe` as below to fix this.
  lng: useConfigStore.getState().preferredLanguage ?? detectedLanguage ?? defaultLanguage,
});
// Hydration and language selection can both change the preferred language.
useConfigStore.subscribe((state, previous) => {
  if (state.preferredLanguage === previous.preferredLanguage) return;
  void i18n.changeLanguage(state.preferredLanguage ?? detectedLanguage ?? defaultLanguage);
});

export { default } from 'i18next';
