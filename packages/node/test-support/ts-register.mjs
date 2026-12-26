// `node --import <this file>`: installs the resolve hook next to it (see ts-resolve-hook.mjs).
import { register } from 'node:module';

register('./ts-resolve-hook.mjs', import.meta.url);
