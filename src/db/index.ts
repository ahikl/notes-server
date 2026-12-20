import { Note, PaginatedResult } from '../index';
import { CHUNK_SIZE, chunkArray, escapeLikePattern } from '../utils';

interface SqlCountResult {
	total: number;
}

interface DbNoteRow {
	id: string;
	title: string;
	content: ArrayBuffer;
	iv?: ArrayBuffer | null;
	auth_tag?: ArrayBuffer | null;
	is_encrypted: number;
	is_deleted: number;
	created_at: string;
	updated_at: string;
}

interface DbStatusRow {
	id: string;
	is_deleted: number;
	updated_at: string;
}

const BASE64_CHUNK_SIZE = 8192;

function base64ToArrayBuffer(base64: string): ArrayBuffer {
	const binaryString = atob(base64);
	const bytes = new Uint8Array(binaryString.length);
	for (let i = 0; i < binaryString.length; i++) {
		bytes[i] = binaryString.charCodeAt(i);
	}
	return bytes.buffer;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
	const bytes = new Uint8Array(buffer);
	let binary = '';
	for (let i = 0; i < bytes.byteLength; i += BASE64_CHUNK_SIZE) {
		const chunk = bytes.subarray(i, i + BASE64_CHUNK_SIZE);
		binary += String.fromCharCode(...chunk);
	}
	return btoa(binary);
}

function convertNoteFromDb(row: DbNoteRow): Note {
	return {
		...row,
		content: row.content ? arrayBufferToBase64(row.content) : '',
		iv: row.iv ? arrayBufferToBase64(row.iv) : undefined,
		auth_tag: row.auth_tag ? arrayBufferToBase64(row.auth_tag) : undefined,
	};
}

function bindInsertStatement(stmt: D1PreparedStatement, note: Note): D1PreparedStatement {
	const contentBuffer = base64ToArrayBuffer(note.content);
	const ivBuffer = note.iv ? base64ToArrayBuffer(note.iv) : null;
	const authTagBuffer = note.auth_tag ? base64ToArrayBuffer(note.auth_tag) : null;
	return stmt.bind(note.id, note.title, contentBuffer, ivBuffer, authTagBuffer, note.is_encrypted, note.created_at, note.updated_at);
}

function bindUpdateStatement(stmt: D1PreparedStatement, note: Note): D1PreparedStatement {
	const contentBuffer = base64ToArrayBuffer(note.content);
	const ivBuffer = note.iv ? base64ToArrayBuffer(note.iv) : null;
	const authTagBuffer = note.auth_tag ? base64ToArrayBuffer(note.auth_tag) : null;
	return stmt.bind(note.title, contentBuffer, ivBuffer, authTagBuffer, note.is_encrypted, note.updated_at, note.id);
}

export const NoteRepo = {
	findAll: async (
		db: D1Database,
		options: {
			search?: string;
			page: number;
			limit: number;
		},
	): Promise<PaginatedResult<Partial<Note>>> => {
		const { search, page, limit } = options;
		const offset = (page - 1) * limit;
		const whereConditions: string[] = ['is_deleted = 0'];
		const params: (string | number)[] = [];

		if (search) {
			whereConditions.push("title LIKE ? ESCAPE '\\'");
			params.push(`%${escapeLikePattern(search)}%`);
		}

		const whereClause = whereConditions.length > 0 ? ' WHERE ' + whereConditions.join(' AND ') : '';

		const results = await db.batch([
			db
				.prepare(
					`SELECT COUNT(*) as total
							 FROM notes${whereClause}`,
				)
				.bind(...params),
			db
				.prepare(
					`SELECT id, title, is_encrypted, created_at, updated_at
							 FROM notes${whereClause}
							 ORDER BY updated_at DESC
							 LIMIT ? OFFSET ?`,
				)
				.bind(...params, limit, offset),
		]);

		const countResult = results[0];
		const listResult = results[1];
		const countRow = countResult.results[0] as unknown as SqlCountResult;
		return {
			total: countRow.total,
			data: listResult.results as unknown as Partial<Note>[],
			page,
			limit,
		};
	},

	findById: async (db: D1Database, id: string): Promise<Note | null> => {
		const row = await db.prepare('SELECT * FROM notes WHERE id = ? AND is_deleted = 0').bind(id).first();
		return row ? convertNoteFromDb(row as unknown as DbNoteRow) : null;
	},

	create: (
		db: D1Database,
		data: {
			id: string;
			title: string;
			content: string;
			iv?: string;
			auth_tag?: string;
			is_encrypted: number;
			created_at: string;
			updated_at: string;
		},
	) => {
		const contentBuffer = base64ToArrayBuffer(data.content);
		const ivBuffer = data.iv ? base64ToArrayBuffer(data.iv) : null;
		const authTagBuffer = data.auth_tag ? base64ToArrayBuffer(data.auth_tag) : null;

		return db
			.prepare(
				'INSERT INTO notes (id, title, content, iv, auth_tag, is_encrypted, created_at, updated_at, is_deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)',
			)
			.bind(data.id, data.title, contentBuffer, ivBuffer, authTagBuffer, data.is_encrypted, data.created_at, data.updated_at)
			.run();
	},

	update: (
		db: D1Database,
		id: string,
		data: {
			title?: string;
			content?: string;
			iv?: string | null;
			auth_tag?: string | null;
			is_encrypted?: number;
			updated_at: string;
		},
	) => {
		const params: (string | number | ArrayBuffer | null)[] = [];
		const sets: string[] = [];

		if (data.title !== undefined) {
			sets.push('title = ?');
			params.push(data.title);
		}
		if (data.content !== undefined) {
			sets.push('content = ?');
			params.push(base64ToArrayBuffer(data.content));
		}
		if (data.iv !== undefined) {
			sets.push('iv = ?');
			params.push(data.iv ? base64ToArrayBuffer(data.iv) : null);
		}
		if (data.auth_tag !== undefined) {
			sets.push('auth_tag = ?');
			params.push(data.auth_tag ? base64ToArrayBuffer(data.auth_tag) : null);
		}
		if (data.is_encrypted !== undefined) {
			sets.push('is_encrypted = ?');
			params.push(data.is_encrypted);
		}

		if (sets.length === 0) return Promise.resolve(null);

		sets.push('updated_at = ?');
		params.push(data.updated_at);

		const query = `UPDATE notes
									 SET ${sets.join(', ')}
									 WHERE id = ? AND is_deleted = 0`;
		params.push(id);

		return db
			.prepare(query)
			.bind(...params)
			.run();
	},

	delete: async (db: D1Database, id: string) =>
		db.prepare('UPDATE notes SET is_deleted = 1, updated_at = ? WHERE id = ? AND is_deleted = 0').bind(new Date().toISOString(), id).run(),

	deleteMany: async (db: D1Database, ids: string[]): Promise<number> => {
		if (ids.length === 0) return 0;
		const uniqueIds = [...new Set(ids)];
		const now = new Date().toISOString();
		const statements = chunkArray(uniqueIds, CHUNK_SIZE).map((chunk) => {
			const placeholders = chunk.map(() => '?').join(',');
			const query = `UPDATE notes SET is_deleted = 1, updated_at = ? WHERE id IN (${placeholders}) AND is_deleted = 0`;
			return db.prepare(query).bind(now, ...chunk);
		});

		const results = await db.batch(statements);
		return results.reduce((total, result) => total + (result.meta.changes ?? 0), 0);
	},

	getAllFull: async (db: D1Database) => {
		const result = await db.prepare('SELECT * FROM notes WHERE is_deleted = 0 ORDER BY updated_at DESC').all();
		return {
			...result,
			results: result.results.map((row) => convertNoteFromDb(row as unknown as DbNoteRow)),
		};
	},

	getAllFullPaged: async (
		db: D1Database,
		options: {
			page: number;
			limit: number;
		},
	) => {
		const { page, limit } = options;
		const offset = (page - 1) * limit;

		const results = await db.batch([
			db.prepare('SELECT COUNT(*) as total FROM notes WHERE is_deleted = 0'),
			db.prepare('SELECT * FROM notes WHERE is_deleted = 0 ORDER BY updated_at DESC LIMIT ? OFFSET ?').bind(limit, offset),
		]);

		const total = (results[0].results[0] as SqlCountResult).total;
		const data = results[1].results.map((row) => convertNoteFromDb(row as unknown as DbNoteRow));

		return {
			total,
			data,
			hasMore: offset + data.length < total,
		};
	},

	insertMany: async (db: D1Database, notes: Note[]) => {
		if (notes.length === 0) return;

		const stmt = db.prepare(`
			INSERT INTO notes (id, title, content, iv, auth_tag, is_encrypted, created_at, updated_at, is_deleted)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
		`);

		await db.batch(notes.map((note) => bindInsertStatement(stmt, note)));
	},

	updateMany: async (db: D1Database, notes: Note[]) => {
		if (notes.length === 0) return;

		const stmt = db.prepare(`
			UPDATE notes SET
				title = ?,
				content = ?,
				iv = ?,
				auth_tag = ?,
				is_encrypted = ?,
				updated_at = ?,
				is_deleted = 0
			WHERE id = ?
		`);

		await db.batch(notes.map((note) => bindUpdateStatement(stmt, note)));
	},

	batchUpsert: async (db: D1Database, notesToInsert: Note[], notesToUpdate: Note[]) => {
		if (notesToInsert.length === 0 && notesToUpdate.length === 0) return;

		const statements: D1PreparedStatement[] = [];

		if (notesToInsert.length > 0) {
			const insertStmt = db.prepare(`
				INSERT INTO notes (id, title, content, iv, auth_tag, is_encrypted, created_at, updated_at, is_deleted)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
			`);
			for (const note of notesToInsert) {
				statements.push(bindInsertStatement(insertStmt, note));
			}
		}

		if (notesToUpdate.length > 0) {
			const updateStmt = db.prepare(`
				UPDATE notes SET
					title = ?,
					content = ?,
					iv = ?,
					auth_tag = ?,
					is_encrypted = ?,
					updated_at = ?,
					is_deleted = 0
				WHERE id = ?
			`);
			for (const note of notesToUpdate) {
				statements.push(bindUpdateStatement(updateStmt, note));
			}
		}

		await db.batch(statements);
	},

	findByIds: async (db: D1Database, ids: string[]): Promise<Note[]> => {
		if (ids.length === 0) return [];
		const uniqueIds = [...new Set(ids)];
		const statements = chunkArray(uniqueIds, CHUNK_SIZE).map((chunk) => {
			const placeholders = chunk.map(() => '?').join(',');
			return db.prepare(`SELECT * FROM notes WHERE id IN (${placeholders})`).bind(...chunk);
		});

		const results = await db.batch(statements);
		const rows: Note[] = [];
		for (const result of results) {
			for (const row of result.results) {
				rows.push(convertNoteFromDb(row as unknown as DbNoteRow));
			}
		}
		return rows;
	},

	findByUpdatedAfter: async (db: D1Database, timestamp: string): Promise<Note[]> => {
		const result = await db.prepare('SELECT * FROM notes WHERE updated_at > ?').bind(timestamp).all();
		return result.results.map((row) => convertNoteFromDb(row as unknown as DbNoteRow));
	},

	findAllWithDeletedStatus: async (db: D1Database): Promise<{ id: string; is_deleted: number; updated_at: string }[]> => {
		const result = await db.prepare('SELECT id, is_deleted, updated_at FROM notes').all();
		return result.results.map((row) => {
			const typedRow = row as unknown as DbStatusRow;
			return {
				id: typedRow.id,
				is_deleted: typedRow.is_deleted,
				updated_at: typedRow.updated_at,
			};
		});
	},
};
