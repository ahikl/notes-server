import { Hono } from 'hono';
import { Env, Note } from '../index';
import { NoteRepo } from '../db/';
import {
	BATCH_DELETE_MAX,
	BATCH_UPSERT_MAX,
	buildErrorResponse,
	isValidBase64,
	normalizeIsoTimestamp,
	parsePositiveInt,
	timingSafeEqualString,
} from '../utils';
import {
	handleSync,
	handleIncrementalSync,
	handleDeletionSync,
	handleRestoreSync,
	handleNewNotes,
	handleFullData,
	handleStatusCheck,
} from './sync';

const notes = new Hono<{ Bindings: Env }>();

function isValidEncryptedFlag(value: unknown): value is 0 | 1 {
	return value === 0 || value === 1;
}

function isUniqueConstraintError(error: unknown): boolean {
	return error instanceof Error && error.message.includes('UNIQUE constraint failed');
}

notes.use('*', async (c, next) => {
	const authHeader = c.req.header('Authorization');
	const expectedKey = c.env.API_KEY;
	if (!expectedKey || !authHeader) {
		return c.json(buildErrorResponse('Unauthorized', 'API Key 无效'), 401);
	}
	const isMatch = await timingSafeEqualString(authHeader, `Bearer ${expectedKey}`);
	if (!isMatch) {
		return c.json(buildErrorResponse('Unauthorized', 'API Key 无效'), 401);
	}
	return next();
});

notes.get('/export/all', async (c) => {
	const result = await NoteRepo.getAllFull(c.env.DB);
	c.header('Content-Disposition', 'attachment; filename="notes_backup.json"');
	return c.json({
		success: true,
		timestamp: new Date().toISOString(),
		count: result.results.length,
		data: result.results,
	});
});

notes.get('/export/paged', async (c) => {
	const page = parsePositiveInt(c.req.query('page'), 1);
	const limit = parsePositiveInt(c.req.query('limit'), 50, 100);

	const result = await NoteRepo.getAllFullPaged(c.env.DB, { page, limit });

	return c.json({
		success: true,
		timestamp: new Date().toISOString(),
		page,
		limit,
		total: result.total,
		hasMore: result.hasMore,
		count: result.data.length,
		data: result.data,
	});
});

notes.get('/', async (c) => {
	const search = c.req.query('search');
	const page = parsePositiveInt(c.req.query('page'), 1);
	const limit = parsePositiveInt(c.req.query('limit'), 20, 100);
	const result = await NoteRepo.findAll(c.env.DB, { search, page, limit });
	return c.json(result);
});

notes.get('/:id', async (c) => {
	const id = c.req.param('id');
	const note = await NoteRepo.findById(c.env.DB, id);
	return note ? c.json(note) : c.json(buildErrorResponse('NOT_FOUND', '笔记未找到'), 404);
});

notes.post('/', async (c) => {
	let body: unknown;
	try {
		body = await c.req.json();
	} catch {
		return c.json(buildErrorResponse('BAD_REQUEST', '请求数据格式错误'), 400);
	}

	if (typeof body !== 'object' || body === null) {
		return c.json(buildErrorResponse('BAD_REQUEST', '请求体必须为 JSON 对象'), 400);
	}

	const record = body as Record<string, unknown>;

	let noteId: string;
	if (record.id === undefined || record.id === null) {
		noteId = crypto.randomUUID();
	} else if (typeof record.id === 'string' && record.id.trim().length > 0) {
		noteId = record.id;
	} else {
		return c.json(buildErrorResponse('BAD_REQUEST', '笔记ID必须为非空字符串'), 400);
	}

	if (typeof record.title !== 'string' || record.title.length === 0 || typeof record.content !== 'string' || record.content.length === 0) {
		return c.json(buildErrorResponse('BAD_REQUEST', '标题和内容不能为空'), 400);
	}

	if (!isValidBase64(record.content)) {
		return c.json(buildErrorResponse('BAD_REQUEST', 'content 必须为合法的 Base64 字符串'), 400);
	}

	let iv: string | undefined;
	if (record.iv !== undefined && record.iv !== null) {
		if (typeof record.iv !== 'string' || !isValidBase64(record.iv)) {
			return c.json(buildErrorResponse('BAD_REQUEST', 'iv 必须为合法的 Base64 字符串'), 400);
		}
		iv = record.iv;
	}

	let authTag: string | undefined;
	if (record.auth_tag !== undefined && record.auth_tag !== null) {
		if (typeof record.auth_tag !== 'string' || !isValidBase64(record.auth_tag)) {
			return c.json(buildErrorResponse('BAD_REQUEST', 'auth_tag 必须为合法的 Base64 字符串'), 400);
		}
		authTag = record.auth_tag;
	}

	const isEncrypted = record.is_encrypted ?? 1;
	if (!isValidEncryptedFlag(isEncrypted)) {
		return c.json(buildErrorResponse('BAD_REQUEST', 'is_encrypted 必须为 0 或 1'), 400);
	}

	const serverTime = new Date().toISOString();

	let validatedCreatedAt = serverTime;
	if (record.created_at !== undefined && record.created_at !== null) {
		const normalized = normalizeIsoTimestamp(record.created_at);
		if (!normalized) {
			return c.json(buildErrorResponse('BAD_REQUEST', 'created_at 时间戳格式无效'), 400);
		}
		validatedCreatedAt = normalized;
	}

	let validatedUpdatedAt = serverTime;
	if (record.updated_at !== undefined && record.updated_at !== null) {
		const normalized = normalizeIsoTimestamp(record.updated_at);
		if (!normalized) {
			return c.json(buildErrorResponse('BAD_REQUEST', 'updated_at 时间戳格式无效'), 400);
		}
		validatedUpdatedAt = normalized;
	}

	try {
		await NoteRepo.create(c.env.DB, {
			id: noteId,
			title: record.title,
			content: record.content,
			iv,
			auth_tag: authTag,
			is_encrypted: isEncrypted,
			created_at: validatedCreatedAt,
			updated_at: validatedUpdatedAt,
		});
	} catch (error) {
		if (isUniqueConstraintError(error)) {
			return c.json(buildErrorResponse('CONFLICT', '笔记ID已存在'), 409);
		}
		throw error;
	}

	return c.json({ success: true, id: noteId }, 201);
});

notes.patch('/:id', async (c) => {
	const id = c.req.param('id');
	let body: unknown;
	try {
		body = await c.req.json();
	} catch {
		return c.json(buildErrorResponse('BAD_REQUEST', '请求数据格式错误'), 400);
	}

	if (typeof body !== 'object' || body === null) {
		return c.json(buildErrorResponse('BAD_REQUEST', '请求体必须为 JSON 对象'), 400);
	}

	const record = body as Record<string, unknown>;
	const updateData: {
		title?: string;
		content?: string;
		iv?: string | null;
		auth_tag?: string | null;
		is_encrypted?: number;
		updated_at: string;
	} = {
		updated_at: new Date().toISOString(),
	};

	if (record.title !== undefined) {
		if (typeof record.title !== 'string') {
			return c.json(buildErrorResponse('BAD_REQUEST', 'title 必须为字符串'), 400);
		}
		updateData.title = record.title;
	}

	if (record.content !== undefined) {
		if (typeof record.content !== 'string' || !isValidBase64(record.content)) {
			return c.json(buildErrorResponse('BAD_REQUEST', 'content 必须为合法的 Base64 字符串'), 400);
		}
		updateData.content = record.content;
	}

	if (record.iv !== undefined) {
		if (record.iv !== null && (typeof record.iv !== 'string' || !isValidBase64(record.iv))) {
			return c.json(buildErrorResponse('BAD_REQUEST', 'iv 必须为合法的 Base64 字符串或 null'), 400);
		}
		updateData.iv = record.iv;
	}

	if (record.auth_tag !== undefined) {
		if (record.auth_tag !== null && (typeof record.auth_tag !== 'string' || !isValidBase64(record.auth_tag))) {
			return c.json(buildErrorResponse('BAD_REQUEST', 'auth_tag 必须为合法的 Base64 字符串或 null'), 400);
		}
		updateData.auth_tag = record.auth_tag;
	}

	if (record.is_encrypted !== undefined) {
		if (!isValidEncryptedFlag(record.is_encrypted)) {
			return c.json(buildErrorResponse('BAD_REQUEST', 'is_encrypted 必须为 0 或 1'), 400);
		}
		updateData.is_encrypted = record.is_encrypted;
	}

	if (record.updated_at !== undefined && record.updated_at !== null) {
		const normalized = normalizeIsoTimestamp(record.updated_at);
		if (!normalized) {
			return c.json(buildErrorResponse('BAD_REQUEST', 'updated_at 时间戳格式无效'), 400);
		}
		updateData.updated_at = normalized;
	}

	const result = await NoteRepo.update(c.env.DB, id, updateData);
	if (!result) {
		return c.json(buildErrorResponse('BAD_REQUEST', '没有可更新的字段'), 400);
	}
	if ((result.meta.changes ?? 0) === 0) {
		return c.json(buildErrorResponse('NOT_FOUND', '笔记未找到'), 404);
	}
	return c.json({ success: true });
});

notes.delete('/batch', async (c) => {
	try {
		const body = (await c.req.json()) as { ids?: unknown };
		const ids = body?.ids;

		if (!Array.isArray(ids) || ids.length === 0) {
			return c.json(buildErrorResponse('BAD_REQUEST', 'ID列表不能为空'), 400);
		}

		if (ids.length > BATCH_DELETE_MAX) {
			return c.json(buildErrorResponse('BAD_REQUEST', `单次最多删除 ${BATCH_DELETE_MAX} 条笔记`), 400);
		}

		const invalidIds = ids.filter((id) => typeof id !== 'string' || !id.trim());
		if (invalidIds.length > 0) {
			return c.json(buildErrorResponse('BAD_REQUEST', '所有ID必须为非空字符串'), 400);
		}

		const deletedCount = await NoteRepo.deleteMany(c.env.DB, ids as string[]);
		return c.json({ success: true, deletedCount, requestedCount: ids.length });
	} catch (error) {
		console.error('Batch delete error:', error);
		return c.json(buildErrorResponse('BAD_REQUEST', '请求数据格式错误'), 400);
	}
});

notes.delete('/:id', async (c) => {
	const id = c.req.param('id');
	const result = await NoteRepo.delete(c.env.DB, id);
	if ((result.meta.changes ?? 0) === 0) {
		return c.json(buildErrorResponse('NOT_FOUND', '笔记未找到'), 404);
	}
	return c.json({ success: true });
});

notes.post('/sync', handleSync);

notes.post('/sync/incremental', handleIncrementalSync);

notes.post('/sync/deletions', handleDeletionSync);

notes.post('/sync/restore', handleRestoreSync);

notes.post('/sync/new', handleNewNotes);

notes.post('/sync/full-data', handleFullData);

notes.post('/sync/status', handleStatusCheck);

notes.post('/batch', async (c) => {
	try {
		const body = (await c.req.json()) as { notes?: unknown };
		const rawNotes = body?.notes;

		if (!Array.isArray(rawNotes) || rawNotes.length === 0) {
			return c.json(buildErrorResponse('BAD_REQUEST', '笔记列表不能为空'), 400);
		}

		if (rawNotes.length > BATCH_UPSERT_MAX) {
			return c.json(buildErrorResponse('BAD_REQUEST', `单次最多上传 ${BATCH_UPSERT_MAX} 条笔记`), 400);
		}

		const dedupedNotesMap = new Map<string, Note>();

		for (const item of rawNotes) {
			if (typeof item !== 'object' || item === null) {
				return c.json(buildErrorResponse('BAD_REQUEST', '每条笔记必须为对象'), 400);
			}

			const note = item as Record<string, unknown>;

			if (typeof note.id !== 'string' || !note.id.trim()) {
				return c.json(buildErrorResponse('BAD_REQUEST', '笔记ID必须为非空字符串'), 400);
			}

			if (typeof note.title !== 'string' || note.title.length === 0 || typeof note.content !== 'string') {
				return c.json(buildErrorResponse('BAD_REQUEST', '每条笔记必须包含有效的标题和内容'), 400);
			}

			if (!isValidBase64(note.content)) {
				return c.json(buildErrorResponse('BAD_REQUEST', '笔记 content 必须为合法的 Base64 字符串'), 400);
			}

			let iv: string | undefined;
			if (note.iv !== undefined && note.iv !== null) {
				if (typeof note.iv !== 'string' || !isValidBase64(note.iv)) {
					return c.json(buildErrorResponse('BAD_REQUEST', '笔记 iv 必须为合法的 Base64 字符串'), 400);
				}
				iv = note.iv;
			}

			let authTag: string | undefined;
			if (note.auth_tag !== undefined && note.auth_tag !== null) {
				if (typeof note.auth_tag !== 'string' || !isValidBase64(note.auth_tag)) {
					return c.json(buildErrorResponse('BAD_REQUEST', '笔记 auth_tag 必须为合法的 Base64 字符串'), 400);
				}
				authTag = note.auth_tag;
			}

			const isEncrypted = note.is_encrypted ?? 1;
			if (!isValidEncryptedFlag(isEncrypted)) {
				return c.json(buildErrorResponse('BAD_REQUEST', 'is_encrypted 必须为 0 或 1'), 400);
			}

			const normalizedUpdatedAt = normalizeIsoTimestamp(note.updated_at);
			if (!normalizedUpdatedAt) {
				return c.json(buildErrorResponse('BAD_REQUEST', '每条笔记必须包含有效的 updated_at 时间戳'), 400);
			}

			let normalizedCreatedAt = normalizedUpdatedAt;
			if (note.created_at !== undefined && note.created_at !== null) {
				const parsedCreatedAt = normalizeIsoTimestamp(note.created_at);
				if (!parsedCreatedAt) {
					return c.json(buildErrorResponse('BAD_REQUEST', 'created_at 时间戳格式无效'), 400);
				}
				normalizedCreatedAt = parsedCreatedAt;
			}

			const normalizedNote: Note = {
				id: note.id,
				title: note.title,
				content: note.content,
				iv,
				auth_tag: authTag,
				is_encrypted: isEncrypted,
				is_deleted: 0,
				created_at: normalizedCreatedAt,
				updated_at: normalizedUpdatedAt,
			};

			const prev = dedupedNotesMap.get(normalizedNote.id);
			if (!prev || new Date(normalizedNote.updated_at).getTime() >= new Date(prev.updated_at).getTime()) {
				dedupedNotesMap.set(normalizedNote.id, normalizedNote);
			}
		}

		const normalizedNotes = [...dedupedNotesMap.values()];

		const existingNotes = await NoteRepo.findByIds(
			c.env.DB,
			normalizedNotes.map((n) => n.id),
		);
		const existingMap = new Map(existingNotes.map((n) => [n.id, n]));

		const notesToInsert: Note[] = [];
		const notesToUpdate: Note[] = [];
		const notesToSkip: string[] = [];

		for (const note of normalizedNotes) {
			const existing = existingMap.get(note.id);
			if (!existing) {
				notesToInsert.push(note);
			} else {
				const clientTime = new Date(note.updated_at).getTime();
				const serverTime = new Date(existing.updated_at).getTime();

				if (clientTime > serverTime) {
					notesToUpdate.push(note);
				} else {
					notesToSkip.push(note.id);
				}
			}
		}

		console.log(`[Batch] Insert: ${notesToInsert.length}, Update: ${notesToUpdate.length}, Skip: ${notesToSkip.length}`);

		await NoteRepo.batchUpsert(c.env.DB, notesToInsert, notesToUpdate);

		return c.json({
			success: true,
			insertedCount: notesToInsert.length,
			updatedCount: notesToUpdate.length,
			skippedCount: notesToSkip.length,
			skippedIds: notesToSkip,
		});
	} catch (error) {
		console.error('Batch upsert error:', error);
		return c.json(buildErrorResponse('BAD_REQUEST', '请求数据格式错误'), 400);
	}
});

export default notes;
