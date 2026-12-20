export const CHUNK_SIZE = 80;
export const BATCH_UPSERT_MAX = 200;
export const BATCH_DELETE_MAX = 500;
export const FULL_DATA_MAX = 200;

const BASE64_REGEX = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const textEncoder = new TextEncoder();

export interface ErrorResponseBody {
	success: false;
	error: string;
	message: string;
}

export function buildErrorResponse(error: string, message: string): ErrorResponseBody {
	return {
		success: false,
		error,
		message,
	};
}

export function chunkArray<T>(items: T[], size: number = CHUNK_SIZE): T[][] {
	if (items.length === 0) return [];
	const chunks: T[][] = [];
	for (let i = 0; i < items.length; i += size) {
		chunks.push(items.slice(i, i + size));
	}
	return chunks;
}

export function normalizeIsoTimestamp(value: unknown): string | null {
	if (typeof value !== 'string' || value.trim().length === 0) {
		return null;
	}
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) {
		return null;
	}
	return date.toISOString();
}

export function isValidBase64(value: string): boolean {
	if (value.length === 0) return true;
	if (value.length % 4 !== 0) return false;
	return BASE64_REGEX.test(value);
}

export function parsePositiveInt(value: string | undefined, defaultValue: number, max?: number): number {
	if (!value) return defaultValue;
	const parsed = Number.parseInt(value, 10);
	if (Number.isNaN(parsed) || parsed < 1) return defaultValue;
	return max !== undefined ? Math.min(parsed, max) : parsed;
}

export function escapeLikePattern(value: string): string {
	return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

export async function timingSafeEqualString(a: string, b: string): Promise<boolean> {
	const [hashA, hashB] = await Promise.all([
		crypto.subtle.digest('SHA-256', textEncoder.encode(a)),
		crypto.subtle.digest('SHA-256', textEncoder.encode(b)),
	]);
	return crypto.subtle.timingSafeEqual(hashA, hashB);
}
