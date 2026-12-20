import { Note } from '../../index';
import { buildErrorResponse, ErrorResponseBody } from '../../utils';
import { DeleteMeta, SyncResponse } from './types';

export function buildSyncResponse(
	toUpdateNotes: Note[],
	toDeleteMeta: DeleteMeta[],
	toRestoreNotes: Note[],
	serverNoteCount: number,
	syncTimestamp: string,
): SyncResponse {
	return {
		success: true,
		toUpdate: toUpdateNotes,
		toDelete: toDeleteMeta,
		toRestore: toRestoreNotes,
		serverNoteCount,
		syncTimestamp,
	};
}

export function buildSyncErrorResponse(error: string, message: string): ErrorResponseBody {
	return buildErrorResponse(error, message);
}
