import { Hono } from 'hono';
import { cors } from 'hono/cors';
import noteRoutes from './routes';
import { buildErrorResponse } from './utils';

export interface Env {
	DB: D1Database;
	API_KEY: string;
	ALLOWED_ORIGINS?: string;
}

export interface Note {
	id: string;
	title: string;
	content: string;
	iv?: string;
	auth_tag?: string;
	is_encrypted: number;
	is_deleted: number;
	created_at: string;
	updated_at: string;
}

export interface PaginatedResult<T> {
	total: number;
	data: T[];
	page: number;
	limit: number;
}

const CLEANUP_RETENTION_DAYS = 30;
const CLEANUP_BATCH_SIZE = 500;

const app = new Hono<{ Bindings: Env }>();

app.use(
	'*',
	cors({
		origin: (origin, c) => {
			const allowedOriginsEnv: string | undefined = c.env.ALLOWED_ORIGINS;
			if (!allowedOriginsEnv || allowedOriginsEnv.trim().length === 0) {
				return origin || '*';
			}
			const allowedList = allowedOriginsEnv
				.split(',')
				.map((item) => item.trim())
				.filter(Boolean);
			return allowedList.includes(origin) ? origin : undefined;
		},
	}),
);

app.route('/api/notes', noteRoutes);

app.onError((err, c) => {
	console.error('[Server Error]', err);
	return c.json(buildErrorResponse('InternalError', '服务器内部错误'), 500);
});

app.notFound((c) => c.json(buildErrorResponse('NOT_FOUND', '请求的资源不存在'), 404));

export default {
	fetch: app.fetch,

	async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
		console.log(`[Scheduled Task] 启动时间: ${new Date().toISOString()} | 触发规则: ${event.cron}`);
		ctx.waitUntil(cleanupExpiredNotes(env));
	},
};

async function cleanupExpiredNotes(env: Env) {
	try {
		const cutoffDate = new Date();
		cutoffDate.setDate(cutoffDate.getDate() - CLEANUP_RETENTION_DAYS);
		const cutoffString = cutoffDate.toISOString();

		let totalDeleted = 0;
		const deleteStmt = env.DB.prepare(
			`
			DELETE FROM notes
			WHERE rowid IN (
				SELECT rowid FROM notes
				WHERE is_deleted = 1 AND updated_at < ?
				LIMIT ?
			)
		`,
		);

		while (true) {
			const result = await deleteStmt.bind(cutoffString, CLEANUP_BATCH_SIZE).run();
			const changes = result.meta.changes ?? 0;
			totalDeleted += changes;
			if (changes < CLEANUP_BATCH_SIZE) {
				break;
			}
		}

		if (totalDeleted > 0) {
			console.log(`[Cleanup Success] 清理了 ${totalDeleted} 条超过 ${CLEANUP_RETENTION_DAYS} 天的软删除笔记。`);
		} else {
			console.log('[Cleanup Info] 无需清理的数据。');
		}
	} catch (err: unknown) {
		console.error('[Cleanup Error] 清理任务执行失败:', err);
	}
}
