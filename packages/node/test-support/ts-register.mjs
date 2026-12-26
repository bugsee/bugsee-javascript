// `node --import <this file>`: installs the resolve hook next to it (see ts-resolve-hook.mjs).
import { registerHooks } from 'node:module';
import { resolve } from './ts-resolve-hook.mjs';

registerHooks({ resolve });
