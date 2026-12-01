import type { FermataBridge } from './index';

declare global {
  interface Window {
    fermata: FermataBridge;
  }
}

export {};
