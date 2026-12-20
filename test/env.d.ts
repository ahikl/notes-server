import type { Env as AppEnv } from '../src/index';

declare module 'cloudflare:test' {
	interface ProvidedEnv extends AppEnv {}
}
