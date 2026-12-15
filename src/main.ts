/**
 * .film Lab アプリケーションエントリポイント。
 */

import './styles/main.css';
import { mountFilmLabApp } from './ui/app';

const rootElement = document.getElementById('app');

if (rootElement) {
  mountFilmLabApp(rootElement);
}
