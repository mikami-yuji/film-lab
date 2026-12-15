/**
 * .film Lab アプリケーションエントリポイント。
 */

import './styles/main.css';
import { registerServiceWorker } from './io/pwa';
import { mountFilmLabApp } from './ui/app';

registerServiceWorker();

const rootElement = document.getElementById('app');

if (rootElement) {
  mountFilmLabApp(rootElement);
}
