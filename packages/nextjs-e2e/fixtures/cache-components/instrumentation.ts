import { register as bugsee } from '@bugsee/nextjs';
export function register() {
  return bugsee('tok', { endpoint: 'http://127.0.0.1:9' });
}
