import { env, createExecutionContext, waitOnExecutionContext, SELF } from 'cloudflare:test';
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import worker, { Env as AppEnv } from '../src/index';
import migration0001 from '../migrations/0001_init_schema.sql?raw';
import migration0002 from '../migrations/0002_optimize_indexes.sql?raw';
import { NoteRepo } from '../src/db';
import { BATCH_DELETE_MAX, BATCH_UPSERT_MAX, FULL_DATA_MAX } from '../src/utils';

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;
const TEST_API_KEY = 'test-api-key-123456';
const AUTH_HEADERS = {
	'Content-Type': 'application/json',
	Authorization: `Bearer ${TEST_API_KEY}`,
};

function makeEnv(overrides: Partial<AppEnv> = {}): AppEnv {
	return {
		...env,
		API_KEY: TEST_API_KEY,
		...overrides,
	};
}

async function applySqlScript(db: D1Database, sql: string) {
	const statements = sql
		.split(';')
		.map((s) => s.trim())
		.filter(Boolean);
	for (const stmt of statements) {
		await db.prepare(stmt).run();
	}
}

async function requestWorker(path: string, init: RequestInit<IncomingRequestCfProperties> = {}, envOverride: Partial<AppEnv> = {}) {
	const request = new IncomingRequest(`http://example.com${path}`, init);
	const ctx = createExecutionContext();
	const response = await worker.fetch(request, makeEnv(envOverride), ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

describe('Notes Server worker', () => {
	beforeAll(async () => {
		await applySqlScript(env.DB, migration0001);
		await applySqlScript(env.DB, migration0002);
	});

	beforeEach(async () => {
		await env.DB.prepare('DELETE FROM notes').run();
	});

	describe('基础路由、鉴权与安全', () => {
		it('根路径返回 404（unit 与 integration 风格）', async () => {
			const unitResp = await requestWorker('/');
			expect(unitResp.status).toBe(404);
			expect(await unitResp.json()).toEqual({
				success: false,
				error: 'NOT_FOUND',
				message: '请求的资源不存在',
			});

			const selfResp = await SELF.fetch('https://example.com');
			expect(selfResp.status).toBe(404);
			expect(await selfResp.json()).toEqual({
				success: false,
				error: 'NOT_FOUND',
				message: '请求的资源不存在',
			});
		});

		it('缺失或错误的 API Key（含不同长度）均返回 401', async () => {
			const noAuthResp = await requestWorker('/api/notes');
			expect(noAuthResp.status).toBe(401);
			expect(await noAuthResp.json()).toEqual({
				success: false,
				error: 'Unauthorized',
				message: 'API Key 无效',
			});

			const shortKeyResp = await requestWorker('/api/notes', {
				headers: { Authorization: 'Bearer short' },
			});
			expect(shortKeyResp.status).toBe(401);

			const wrongKeyResp = await requestWorker('/api/notes', {
				headers: { Authorization: 'Bearer test-api-key-654321' },
			});
			expect(wrongKeyResp.status).toBe(401);

			const okResp = await requestWorker('/api/notes', {
				headers: { Authorization: `Bearer ${TEST_API_KEY}` },
			});
			expect(okResp.status).toBe(200);
		});

		it('支持 ALLOWED_ORIGINS 白名单 CORS 校验', async () => {
			const allowedResp = await requestWorker(
				'/api/notes',
				{
					headers: {
						Origin: 'https://app.example.com',
						Authorization: `Bearer ${TEST_API_KEY}`,
					},
				},
				{ ALLOWED_ORIGINS: 'https://app.example.com, https://admin.example.com' },
			);
			expect(allowedResp.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example.com');

			const deniedResp = await requestWorker(
				'/api/notes',
				{
					headers: {
						Origin: 'https://evil.example.com',
						Authorization: `Bearer ${TEST_API_KEY}`,
					},
				},
				{ ALLOWED_ORIGINS: 'https://app.example.com' },
			);
			expect(deniedResp.headers.get('Access-Control-Allow-Origin')).toBeNull();
		});
	});

	describe('笔记 CRUD 与边界校验', () => {
		it('完整 CRUD：创建（含自动 UUID）、查询、更新、删除与 404 边界', async () => {
			// 自动生成 UUID 创建
			const createResp = await requestWorker('/api/notes', {
				method: 'POST',
				headers: AUTH_HEADERS,
				body: JSON.stringify({
					title: '第一篇笔记',
					content: btoa('hello world'),
					iv: btoa('123456789012'),
					auth_tag: btoa('tag1234567890123'),
					is_encrypted: 1,
					created_at: '2026-01-01T08:00:00+08:00',
					updated_at: '2026-01-01T09:00:00+08:00',
				}),
			});
			expect(createResp.status).toBe(201);
			const createdBody = (await createResp.json()) as { success: boolean; id: string };
			expect(createdBody.success).toBe(true);
			expect(createdBody.id).toBeTruthy();

			// 查询详情，验证时间戳已标准化为 UTC ISO 格式
			const getResp = await requestWorker(`/api/notes/${createdBody.id}`, {
				headers: AUTH_HEADERS,
			});
			expect(getResp.status).toBe(200);
			const note = (await getResp.json()) as Record<string, unknown>;
			expect(note.title).toBe('第一篇笔记');
			expect(note.content).toBe(btoa('hello world'));
			expect(note.created_at).toBe('2026-01-01T00:00:00.000Z');
			expect(note.updated_at).toBe('2026-01-01T01:00:00.000Z');

			// 重复 ID 创建返回 409
			const dupResp = await requestWorker('/api/notes', {
				method: 'POST',
				headers: AUTH_HEADERS,
				body: JSON.stringify({
					id: createdBody.id,
					title: '重复笔记',
					content: btoa('dup'),
				}),
			});
			expect(dupResp.status).toBe(409);
			expect(await dupResp.json()).toMatchObject({ success: false, error: 'CONFLICT' });

			// 更新
			const patchResp = await requestWorker(`/api/notes/${createdBody.id}`, {
				method: 'PATCH',
				headers: AUTH_HEADERS,
				body: JSON.stringify({ title: '已更新标题' }),
			});
			expect(patchResp.status).toBe(200);

			// 空 PATCH（或仅传 updated_at）返回 400
			const emptyPatchResp = await requestWorker(`/api/notes/${createdBody.id}`, {
				method: 'PATCH',
				headers: AUTH_HEADERS,
				body: JSON.stringify({ updated_at: new Date().toISOString() }),
			});
			expect(emptyPatchResp.status).toBe(400);
			expect(await emptyPatchResp.json()).toMatchObject({ success: false, error: 'BAD_REQUEST' });

			// 更新不存在的笔记返回 404
			const patch404 = await requestWorker('/api/notes/non-existent-id', {
				method: 'PATCH',
				headers: AUTH_HEADERS,
				body: JSON.stringify({ title: '无' }),
			});
			expect(patch404.status).toBe(404);

			// 删除
			const deleteResp = await requestWorker(`/api/notes/${createdBody.id}`, {
				method: 'DELETE',
				headers: AUTH_HEADERS,
			});
			expect(deleteResp.status).toBe(200);

			// 重复删除返回 404
			const delete404 = await requestWorker(`/api/notes/${createdBody.id}`, {
				method: 'DELETE',
				headers: AUTH_HEADERS,
			});
			expect(delete404.status).toBe(404);

			// 查询已删除笔记返回 404
			const get404 = await requestWorker(`/api/notes/${createdBody.id}`, {
				headers: AUTH_HEADERS,
			});
			expect(get404.status).toBe(404);
		});

		it('非法 Base64 返回 400 而不是 500', async () => {
			const resp = await requestWorker('/api/notes', {
				method: 'POST',
				headers: AUTH_HEADERS,
				body: JSON.stringify({
					title: '非法内容',
					content: 'not-valid-base64!!!',
				}),
			});
			expect(resp.status).toBe(400);
			expect(await resp.json()).toMatchObject({ success: false, error: 'BAD_REQUEST' });
		});

		it('非法分页参数回退默认值，且搜索支持转义通配符并仅匹配标题', async () => {
			await requestWorker('/api/notes', {
				method: 'POST',
				headers: AUTH_HEADERS,
				body: JSON.stringify({
					id: 'n-like-1',
					title: '100%_test\\note',
					content: btoa('secret-keyword-in-blob'),
				}),
			});
			await requestWorker('/api/notes', {
				method: 'POST',
				headers: AUTH_HEADERS,
				body: JSON.stringify({
					id: 'n-like-2',
					title: '1000Xtestnote',
					content: btoa('other'),
				}),
			});

			const listResp = await requestWorker('/api/notes?page=abc&limit=-5', {
				headers: AUTH_HEADERS,
			});
			expect(listResp.status).toBe(200);
			const listData = (await listResp.json()) as { page: number; limit: number; total: number };
			expect(listData.page).toBe(1);
			expect(listData.limit).toBe(20);
			expect(listData.total).toBe(2);

			const searchWildcardResp = await requestWorker(`/api/notes?search=${encodeURIComponent('100%_')}`, {
				headers: AUTH_HEADERS,
			});
			const searchWildcardData = (await searchWildcardResp.json()) as { total: number; data: { id: string }[] };
			expect(searchWildcardData.total).toBe(1);
			expect(searchWildcardData.data[0].id).toBe('n-like-1');

			const searchBlobResp = await requestWorker('/api/notes?search=secret-keyword-in-blob', {
				headers: AUTH_HEADERS,
			});
			const searchBlobData = (await searchBlobResp.json()) as { total: number };
			expect(searchBlobData.total).toBe(0);
		});
	});

	describe('批量操作与分片（> 100 参数）', () => {
		it('支持批量去重与时间戳新旧冲突处理', async () => {
			// 先插入一条基准数据
			await requestWorker('/api/notes/batch', {
				method: 'POST',
				headers: AUTH_HEADERS,
				body: JSON.stringify({
					notes: [
						{
							id: 'conflict-1',
							title: '旧版本',
							content: btoa('old'),
							is_encrypted: 0,
							updated_at: '2026-01-02T00:00:00Z',
						},
					],
				}),
			});

			// 上传包含重复 ID（按较新去重）、较旧冲突（跳过）和新记录
			const batchResp = await requestWorker('/api/notes/batch', {
				method: 'POST',
				headers: AUTH_HEADERS,
				body: JSON.stringify({
					notes: [
						{
							id: 'dup-1',
							title: '较旧重复项',
							content: btoa('old-dup'),
							updated_at: '2026-01-01T00:00:00Z',
						},
						{
							id: 'dup-1',
							title: '较新重复项',
							content: btoa('new-dup'),
							updated_at: '2026-01-03T00:00:00Z',
						},
						{
							id: 'conflict-1',
							title: '过期版本',
							content: btoa('stale'),
							updated_at: '2026-01-01T00:00:00Z',
						},
					],
				}),
			});
			expect(batchResp.status).toBe(200);
			const result = (await batchResp.json()) as {
				success: boolean;
				insertedCount: number;
				updatedCount: number;
				skippedCount: number;
				skippedIds: string[];
			};
			expect(result).toEqual({
				success: true,
				insertedCount: 1,
				updatedCount: 0,
				skippedCount: 1,
				skippedIds: ['conflict-1'],
			});

			const dupNote = await NoteRepo.findById(env.DB, 'dup-1');
			expect(dupNote?.title).toBe('较新重复项');
			expect(dupNote?.created_at).toBe('2026-01-03T00:00:00.000Z');
		});

		it('批量操作超过 100 条数据时自动分片不报错', async () => {
			const count = 120;
			const notes = Array.from({ length: count }, (_, i) => ({
				id: `chunk-note-${i}`,
				title: `Note ${i}`,
				content: btoa(`content-${i}`),
				is_encrypted: 0,
				created_at: '2026-01-01T00:00:00.000Z',
				updated_at: '2026-01-01T00:00:00.000Z',
			}));

			const insertResp = await requestWorker('/api/notes/batch', {
				method: 'POST',
				headers: AUTH_HEADERS,
				body: JSON.stringify({ notes }),
			});
			expect(insertResp.status).toBe(200);
			expect(await insertResp.json()).toMatchObject({ success: true, insertedCount: count });

			const ids = notes.map((n) => n.id);
			const found = await NoteRepo.findByIds(env.DB, ids);
			expect(found).toHaveLength(count);

			const deleteResp = await requestWorker('/api/notes/batch', {
				method: 'DELETE',
				headers: AUTH_HEADERS,
				body: JSON.stringify({ ids }),
			});
			expect(deleteResp.status).toBe(200);
			expect(await deleteResp.json()).toEqual({
				success: true,
				deletedCount: count,
				requestedCount: count,
			});
		});

		it('超过批量数组上限返回 400', async () => {
			const tooManyNotes = Array.from({ length: BATCH_UPSERT_MAX + 1 }, (_, i) => ({
				id: `limit-n-${i}`,
				title: 'T',
				content: btoa('c'),
				updated_at: '2026-01-01T00:00:00.000Z',
			}));
			const upsertResp = await requestWorker('/api/notes/batch', {
				method: 'POST',
				headers: AUTH_HEADERS,
				body: JSON.stringify({ notes: tooManyNotes }),
			});
			expect(upsertResp.status).toBe(400);

			const tooManyDeleteIds = Array.from({ length: BATCH_DELETE_MAX + 1 }, (_, i) => `d-${i}`);
			const deleteResp = await requestWorker('/api/notes/batch', {
				method: 'DELETE',
				headers: AUTH_HEADERS,
				body: JSON.stringify({ ids: tooManyDeleteIds }),
			});
			expect(deleteResp.status).toBe(400);

			const tooManyFullDataIds = Array.from({ length: FULL_DATA_MAX + 1 }, (_, i) => `f-${i}`);
			const fullDataResp = await requestWorker('/api/notes/sync/full-data', {
				method: 'POST',
				headers: AUTH_HEADERS,
				body: JSON.stringify({ ids: tooManyFullDataIds }),
			});
			expect(fullDataResp.status).toBe(400);
		});
	});

	describe('聚合同步与细粒度同步', () => {
		it('正确处理更新、新增、删除、恢复及非标准 ISO 时间戳', async () => {
			await NoteRepo.batchUpsert(
				env.DB,
				[
					{
						id: 'sync-update',
						title: '服务端已更新',
						content: btoa('updated'),
						is_encrypted: 0,
						is_deleted: 0,
						created_at: '2026-01-01T00:00:00.000Z',
						updated_at: '2026-01-02T00:00:00.500Z',
					},
					{
						id: 'sync-new',
						title: '服务端新增',
						content: btoa('new'),
						is_encrypted: 0,
						is_deleted: 0,
						created_at: '2026-01-01T00:00:00.000Z',
						updated_at: '2026-01-01T12:00:00.000Z',
					},
					{
						id: 'sync-restore',
						title: '需要恢复',
						content: btoa('restore'),
						is_encrypted: 0,
						is_deleted: 0,
						created_at: '2026-01-01T00:00:00.000Z',
						updated_at: '2026-01-01T10:00:00.000Z',
					},
				],
				[],
			);

			// 插入一条已删除笔记
			await env.DB.prepare(
				'INSERT INTO notes (id, title, content, is_encrypted, is_deleted, created_at, updated_at) VALUES (?, ?, ?, 0, 1, ?, ?)',
			)
				.bind('sync-delete', '已删除', new Uint8Array([1, 2, 3]).buffer, '2026-01-01T00:00:00.000Z', '2026-01-02T01:00:00.000Z')
				.run();

			const beforeSync = Date.now();
			const syncResp = await requestWorker('/api/notes/sync', {
				method: 'POST',
				headers: AUTH_HEADERS,
				body: JSON.stringify({
					localNoteIds: ['sync-update', 'sync-delete', 'sync-restore'],
					localDeletedNoteIds: ['sync-restore'],
					// 故意传入无毫秒且带时区偏移的时间戳（UTC 为 2026-01-02T00:00:00.000Z）
					lastSyncTimestamp: '2026-01-02T08:00:00+08:00',
				}),
			});
			const afterSync = Date.now();

			expect(syncResp.status).toBe(200);
			const data = (await syncResp.json()) as {
				success: true;
				toUpdate: { id: string }[];
				toDelete: { id: string; is_deleted: 1 }[];
				toRestore: { id: string }[];
				serverNoteCount: number;
				syncTimestamp: string;
			};

			expect(data.success).toBe(true);
			expect(data.toUpdate.map((n) => n.id).sort()).toEqual(['sync-new', 'sync-update']);
			expect(data.toDelete.map((n) => n.id)).toEqual(['sync-delete']);
			expect(data.toRestore.map((n) => n.id)).toEqual(['sync-restore']);
			expect(data.serverNoteCount).toBe(3);

			const syncTs = new Date(data.syncTimestamp).getTime();
			expect(syncTs).toBeGreaterThanOrEqual(beforeSync);
			expect(syncTs).toBeLessThanOrEqual(afterSync);

			// 细粒度增量接口验证
			const incResp = await requestWorker('/api/notes/sync/incremental', {
				method: 'POST',
				headers: AUTH_HEADERS,
				body: JSON.stringify({
					localNoteIds: ['sync-update', 'sync-delete'],
					lastSyncTimestamp: '2026-01-02T08:00:00+08:00',
				}),
			});
			expect(incResp.status).toBe(200);
			const incData = (await incResp.json()) as { notes: { id: string }[]; count: number };
			expect(incData.count).toBe(1);
			expect(incData.notes[0].id).toBe('sync-update');
		});
	});
});
