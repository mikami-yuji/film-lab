/**
 * PWA（Service Worker 登録およびインストールプロンプト制御）ユーティリティ。
 */

/** ブラウザの beforeinstallprompt イベント型 */
export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

/** インストールプロンプト制御オブジェクト */
export interface InstallPromptController {
  promptInstall: () => Promise<boolean>;
}

/**
 * Service Worker の登録が可能な環境（HTTPS または localhost）か判定し、sw.js を登録する。
 * 失敗時は例外を握りつぶし、通常 Web アプリとしての動作を妨げない。
 */
export function registerServiceWorker(): void {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return;
  }

  const { protocol, hostname } = window.location;
  const isSecureContextForSw =
    protocol === 'https:' || hostname === 'localhost' || hostname === '127.0.0.1';

  if (!isSecureContextForSw) {
    return;
  }

  const register = (): void => {
    void navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {
      // Service Worker 未対応・ブロック環境でもアプリ本体は継続動作させる
    });
  };

  if (document.readyState === 'complete') {
    register();
  } else {
    window.addEventListener('load', register, { once: true });
  }
}

/**
 * PWA インストールプロンプト（beforeinstallprompt / appinstalled）を監視し、
 * UI からインストールダイアログを呼び出せるコントローラを返す。
 * @param onAvailabilityChange インストール可能状態の変化時コールバック
 * @returns インストール実行関数を含むコントローラ
 */
export function setupInstallPrompt(
  onAvailabilityChange: (canInstall: boolean) => void
): InstallPromptController {
  let deferredEvent: BeforeInstallPromptEvent | null = null;

  if (typeof window === 'undefined') {
    return {
      promptInstall: async (): Promise<boolean> => false,
    };
  }

  window.addEventListener('beforeinstallprompt', (event: Event) => {
    event.preventDefault();
    deferredEvent = event as BeforeInstallPromptEvent;
    onAvailabilityChange(true);
  });

  window.addEventListener('appinstalled', () => {
    deferredEvent = null;
    onAvailabilityChange(false);
  });

  return {
    promptInstall: async (): Promise<boolean> => {
      if (!deferredEvent) {
        return false;
      }

      const targetEvent = deferredEvent;
      deferredEvent = null;

      try {
        await targetEvent.prompt();
        const choice = await targetEvent.userChoice;
        onAvailabilityChange(false);
        return choice.outcome === 'accepted';
      } catch {
        onAvailabilityChange(false);
        return false;
      }
    },
  };
}
