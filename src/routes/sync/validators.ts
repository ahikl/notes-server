import { normalizeIsoTimestamp } from '../../utils';
import { SyncRequest } from './types';

export interface ValidationError {
	valid: false;
	error: string;
	message: string;
}

export interface ValidationSuccess {
	valid: true;
	data: SyncRequest;
}

export type ValidationResult = ValidationError | ValidationSuccess;

export function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

export function validateSyncRequest(body: unknown): ValidationResult {
	if (typeof body !== 'object' || body === null) {
		return {
			valid: false,
			error: 'BAD_REQUEST',
			message: '请求体必须为 JSON 对象',
		};
	}

	const bodyRecord = body as Record<string, unknown>;

	if (!isStringArray(bodyRecord.localNoteIds)) {
		return {
			valid: false,
			error: 'BAD_REQUEST',
			message: 'localNoteIds must be an array of strings',
		};
	}

	const lastSyncTimestamp = bodyRecord.lastSyncTimestamp;
	if (!lastSyncTimestamp || typeof lastSyncTimestamp !== 'string') {
		return {
			valid: false,
			error: 'BAD_REQUEST',
			message: 'lastSyncTimestamp is required',
		};
	}

	const normalizedTimestamp = normalizeIsoTimestamp(lastSyncTimestamp);
	if (!normalizedTimestamp) {
		return {
			valid: false,
			error: 'BAD_REQUEST',
			message: 'Invalid lastSyncTimestamp format',
		};
	}

	let localDeletedNoteIds: string[] | undefined;
	if (bodyRecord.localDeletedNoteIds !== undefined) {
		if (!isStringArray(bodyRecord.localDeletedNoteIds)) {
			return {
				valid: false,
				error: 'BAD_REQUEST',
				message: 'localDeletedNoteIds must be an array of strings if provided',
			};
		}
		localDeletedNoteIds = bodyRecord.localDeletedNoteIds;
	}

	return {
		valid: true,
		data: {
			localNoteIds: bodyRecord.localNoteIds,
			localDeletedNoteIds,
			lastSyncTimestamp: normalizedTimestamp,
		},
	};
}
